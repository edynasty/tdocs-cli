import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { MANIFEST_FILE, syncInit, syncStatus, syncPush, syncPull } from '../src/sync.mjs';
import { runCli } from '../src/cli.mjs';

function createFakeDrive(cosUploadUrl, downloadBaseUrl) {
  const folders = new Map([['ROOT_SPACE', []]]);
  const docs = new Map();
  let seq = 1;

  const client = {
    calls: [],
    async callTool(name, args) {
      this.calls.push({ name, args });

      if (name === 'manage.list_file') {
        const items = folders.get(args.parent_id) || [];
        return { error_code: 0, finish: true, files: items };
      }

      if (name === 'manage.create_file') {
        const id = `ID_${seq++}`;
        const item = {
          file_id: id,
          title: args.title,
          name: args.title,
          type: args.type,
          doc_url: `https://docs.qq.com/aio/${id}`,
        };
        if (args.type === 10) {
          folders.set(id, []);
        } else {
          docs.set(id, { ...item, content: '' });
        }
        const parentList = folders.get(args.parent_id) || [];
        parentList.push(item);
        folders.set(args.parent_id, parentList);
        return { error_code: 0, ...item };
      }

      if (name === 'smartcanvas.create_smartcanvas_by_mdx') {
        const id = `SC_${seq++}`;
        const item = {
          file_id: id,
          title: args.title,
          type: 8,
          url: `https://docs.qq.com/aio/${id}`,
          doc_url: `https://docs.qq.com/aio/${id}`,
        };
        docs.set(id, { ...item, content: args.mdx });
        const parentId = args.parent_id || 'ROOT_SPACE';
        const parentList = folders.get(parentId) || [];
        parentList.push(item);
        folders.set(parentId, parentList);
        return { error_code: 0, file_id: id, url: item.url };
      }

      if (name === 'smartcanvas.read') {
        const doc = docs.get(args.file_id);
        if (!doc) return { error_code: 404, error_msg: 'not found' };
        return { error_code: 0, content: doc.content, next_token: '' };
      }

      if (name === 'smartcanvas.overwrite_page') {
        const doc = docs.get(args.file_id);
        if (!doc) return { error_code: 404, error_msg: 'not found' };
        doc.content = args.content;
        return { error_code: 0, inserted_block_ids: ['blk-1'] };
      }

      if (name === 'manage.upload_image') {
        return { error_code: 0, image_id: `img_${args.file_name}` };
      }

      if (name === 'manage.apply_upload') {
        return {
          error_code: 0,
          task_id: `up_${seq++}`,
          obj_key: `obj/${args.name}`,
          upload_url: cosUploadUrl,
        };
      }

      if (name === 'manage.complete_upload') {
        const id = `BIN_${seq++}`;
        const item = {
          file_id: id,
          title: args.name,
          ext: args.ext,
          type: args.ext === 'pdf' ? 5 : 1,
          doc_url: `https://docs.qq.com/pdf/${id}`,
        };
        docs.set(id, item);
        return {
          error_code: 0,
          task_id: args.task_id,
          status: 4,
          file_id: id,
          tencent_doc_url: item.doc_url,
        };
      }

      if (name === 'manage.set_privilege') {
        return { error_code: 0 };
      }

      if (name === 'manage.apply_download') {
        return { error_code: 0, task_id: `dl_${args.file_id}` };
      }

      if (name === 'manage.query_task') {
        const fid = args.task_id.replace(/^dl_/, '');
        return {
          error_code: 0,
          task_id: args.task_id,
          progress: 100,
          file_id: fid,
          url: `${downloadBaseUrl}/${fid}.pdf`,
        };
      }

      throw new Error(`Unhandled mock tool: ${name}`);
    },
  };

  return { client, folders, docs };
}

describe('project sync (push, pull, binaries, auto-discover, conflicts)', () => {
  it('pushes *.md + nested folders + non-Markdown binaries, honors .gitignore, and detects remote conflicts', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-sync-push-'));
    const cosSrv = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.writeHead(200);
      res.end();
    });
    await new Promise((r) => cosSrv.listen(0, '127.0.0.1', r));
    const cosUrl = `http://127.0.0.1:${cosSrv.address().port}/put`;

    try {
      await fs.writeFile(path.join(tmpDir, '.gitignore'), 'ignored.md\nsecret-dir/\n', 'utf8');
      await fs.writeFile(path.join(tmpDir, 'ignored.md'), '# Do not sync', 'utf8');
      await fs.mkdir(path.join(tmpDir, 'secret-dir'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'secret-dir', 'a.md'), '# Ignored', 'utf8');
      await fs.writeFile(path.join(tmpDir, 'README.md'), '# Project Overview\n![Logo](./logo.png)', 'utf8');
      await fs.writeFile(path.join(tmpDir, 'logo.png'), Buffer.from([137, 80, 78, 71]));
      await fs.mkdir(path.join(tmpDir, 'specs'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'specs', 'proposal.pdf'), Buffer.from('%PDF-1.4 spec'));

      await syncInit({ dir: tmpDir, parentId: 'ROOT_SPACE', profile: 'enterprise' });

      const { client, docs } = createFakeDrive(cosUrl, 'http://127.0.0.1:1');
      const res1 = await syncPush(client, { dir: tmpDir, shareEnterRule: 'edit' });

      assert.equal(res1.created.length, 2); // README.md + specs/proposal.pdf (logo.png embedded, ignored.md ignored)
      assert.equal(res1.conflicts.length, 0);

      const manifest = JSON.parse(await fs.readFile(path.join(tmpDir, MANIFEST_FILE), 'utf8'));
      assert.ok(manifest.files['README.md']);
      assert.equal(manifest.files['README.md'].kind, 'smartcanvas');
      assert.ok(manifest.files['specs/proposal.pdf']);
      assert.equal(manifest.files['specs/proposal.pdf'].kind, 'binary');
      assert.equal(manifest.files['ignored.md'], undefined);
      assert.equal(manifest.files['logo.png'], undefined); // embedded into README.md, not duplicated as raw file
      assert.ok(manifest.folders['specs']);

      // Simulate teammate editing README.md remotely AND user editing locally -> must flag conflict!
      const readmeId = manifest.files['README.md'].fileId;
      docs.get(readmeId).content = '# Teammate Remote Edit\n<Callout>Important</Callout>';
      await fs.writeFile(path.join(tmpDir, 'README.md'), '# My Local Edit\n![Logo](./logo.png)', 'utf8');

      const res2 = await syncPush(client, { dir: tmpDir });
      assert.equal(res2.conflicts.length, 1);
      assert.equal(res2.conflicts[0].relPath, 'README.md');
      assert.equal(docs.get(readmeId).content, '# Teammate Remote Edit\n<Callout>Important</Callout>');

      // With --force, local README.md overwrites remote without re-uploading unchanged specs/proposal.pdf
      const res3 = await syncPush(client, { dir: tmpDir, force: true });
      assert.equal(res3.updated.length, 1);
      assert.equal(res3.updated[0].relPath, 'README.md');
      assert.match(docs.get(readmeId).content, /# My Local Edit/);
    } finally {
      await new Promise((r) => cosSrv.close(r));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('pulls MDX verbatim, blocks overwriting dirty local files, and auto-discovers new remote teammate docs safely', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-sync-pull-'));
    const dlSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.end('%PDF-TEAMMATE-REPORT');
    });
    await new Promise((r) => dlSrv.listen(0, '127.0.0.1', r));
    const dlBase = `http://127.0.0.1:${dlSrv.address().port}`;

    try {
      await fs.writeFile(path.join(tmpDir, 'plan.md'), '# Plan v1', 'utf8');
      await syncInit({ dir: tmpDir, parentId: 'ROOT_SPACE', profile: 'enterprise' });
      const { client, folders, docs } = createFakeDrive('http://127.0.0.1:1', dlBase);

      await syncPush(client, { dir: tmpDir });
      const manifest = JSON.parse(await fs.readFile(path.join(tmpDir, MANIFEST_FILE), 'utf8'));
      const planId = manifest.files['plan.md'].fileId;

      // Remote edits plan.md with MDX Callout AND teammate creates a new subfolder + SmartCanvas + traversal-named doc + PDF!
      docs.get(planId).content = '# Plan v2\n<Callout icon="info">Keep MDX verbatim</Callout>';

      const newFolderId = 'SUB_TEAM';
      folders.set(newFolderId, [
        { file_id: 'SC_NEW_1', title: '会议纪要', type: 8, doc_url: 'https://docs.qq.com/aio/SC_NEW_1' },
      ]);
      docs.set('SC_NEW_1', { file_id: 'SC_NEW_1', title: '会议纪要', type: 8, content: '# 周会纪要\n- Item 1' });

      docs.set('SC_EVIL', { file_id: 'SC_EVIL', title: '../../evil', type: 8, content: '# Safe Content' });
      docs.set('PDF_NEW', { file_id: 'PDF_NEW', title: '合同扫描件.pdf', type: 5, ext: 'pdf', doc_url: 'https://docs.qq.com/pdf/PDF_NEW' });

      folders.get('ROOT_SPACE').push(
        { file_id: newFolderId, title: 'team-notes', type: 10 },
        { file_id: 'SC_EVIL', title: '../../evil', type: 8, doc_url: 'https://docs.qq.com/aio/SC_EVIL' },
        { file_id: 'PDF_NEW', title: '合同扫描件.pdf', type: 5, ext: 'pdf', doc_url: 'https://docs.qq.com/pdf/PDF_NEW' },
      );

      // Pull with auto-discovery enabled (default)
      const pullRes = await syncPull(client, { dir: tmpDir });
      assert.equal(pullRes.conflicts.length, 0);
      assert.equal(await fs.readFile(path.join(tmpDir, 'plan.md'), 'utf8'), '# Plan v2\n<Callout icon="info">Keep MDX verbatim</Callout>');
      assert.equal(await fs.readFile(path.join(tmpDir, 'team-notes', '会议纪要.md'), 'utf8'), '# 周会纪要\n- Item 1');
      assert.equal(await fs.readFile(path.join(tmpDir, 'evil.md'), 'utf8'), '# Safe Content');
      assert.equal(await fs.readFile(path.join(tmpDir, '合同扫描件.pdf'), 'utf8'), '%PDF-TEAMMATE-REPORT');

      // Local edit on plan.md -> subsequent pull must flag conflict unless --force
      await fs.writeFile(path.join(tmpDir, 'plan.md'), '# Unsaved local edit', 'utf8');
      docs.get(planId).content = '# Plan v3';

      const conflictRes = await syncPull(client, { dir: tmpDir, discover: false });
      assert.equal(conflictRes.conflicts.length, 1);
      assert.equal(conflictRes.conflicts[0].relPath, 'plan.md');
      assert.equal(await fs.readFile(path.join(tmpDir, 'plan.md'), 'utf8'), '# Unsaved local edit');

      // syncStatus detects local modification cleanly
      const st = await syncStatus({ dir: tmpDir });
      assert.ok(st.modifiedLocal.includes('plan.md'));
    } finally {
      await new Promise((r) => dlSrv.close(r));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('wires tdocs sync status cleanly through runCli', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-sync-cli-'));
    try {
      await syncInit({ dir: tmpDir, parentId: 'ROOT_SPACE', profile: 'enterprise' });
      await fs.writeFile(path.join(tmpDir, 'doc.md'), '# Hello', 'utf8');
      let stdout = '';
      const code = await runCli(['sync', 'status', '--dir', tmpDir, '--json'], {
        stdout: (s) => { stdout += s; },
        stderr: () => {},
      });
      assert.equal(code, 0);
      const parsed = JSON.parse(stdout);
      assert.equal(parsed.parentId, 'ROOT_SPACE');
      assert.ok(parsed.untrackedLocal.includes('doc.md'));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
