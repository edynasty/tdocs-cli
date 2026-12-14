import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  parseFileIdFromInput,
  resolveFileId,
  truncateTitle,
  sanitizeLocalName,
} from '../src/resolve.mjs';
import {
  sha256,
  assertNoUnsupportedTags,
  prepareMarkdownForSmartCanvas,
} from '../src/markdown.mjs';
import { uploadLocalFile, exportRemoteFile } from '../src/transfer.mjs';
import { TdocsError } from '../src/errors.mjs';

describe('resolve helpers', () => {
  it('parses file IDs from raw IDs and personal/enterprise docs.qq.com URLs', () => {
    assert.equal(parseFileIdFromInput('OExampleSpaceId123').fileId, 'OExampleSpaceId123');
    assert.equal(
      parseFileIdFromInput('https://corp.docs.qq.com/desktop/mydoc/folder/OExampleSpaceId123').fileId,
      'OExampleSpaceId123',
    );
    assert.equal(
      parseFileIdFromInput('https://docs.qq.com/aio/DQ1234567890abcdef?tab=000001').fileId,
      'DQ1234567890abcdef',
    );
    assert.equal(
      parseFileIdFromInput('https://docs.qq.com/doc/DWabcXYZ123').fileId,
      'DWabcXYZ123',
    );
    const shortUrl = parseFileIdFromInput('https://docs.qq.com/s/shortToken99');
    assert.equal(shortUrl.fileId, null);
    assert.equal(shortUrl.url, 'https://docs.qq.com/s/shortToken99');
  });

  it('falls back to manage.query_file_info({ url }) for short/opaque URLs', async () => {
    let called = null;
    const mockClient = {
      async callTool(name, args) {
        called = { name, args };
        return { error_code: 0, file: { file_id: 'RESOLVED_ID_999' } };
      },
    };
    const id = await resolveFileId(mockClient, 'https://docs.qq.com/s/shortToken99');
    assert.equal(id, 'RESOLVED_ID_999');
    assert.deepEqual(called, {
      name: 'manage.query_file_info',
      args: { url: 'https://docs.qq.com/s/shortToken99' },
    });
  });

  it('truncates titles to <=36 chars deterministically and disambiguates collisions', () => {
    assert.equal(truncateTitle('架构设计文档'), '架构设计文档');

    const long1 = '这是一个非常非常非常非常非常非常非常非常非常非常长的项目技术架构评审文档_版本A';
    const long2 = '这是一个非常非常非常非常非常非常非常非常非常非常长的项目技术架构评审文档_版本B';
    const used = new Set();
    const t1 = truncateTitle(long1, 36, used);
    used.add(t1);
    const t2 = truncateTitle(long2, 36, used);

    assert.ok([...t1].length <= 36);
    assert.ok([...t2].length <= 36);
    assert.notEqual(t1, t2);
  });

  it('sanitizes untrusted remote titles against path traversal and illegal filename chars', () => {
    assert.equal(sanitizeLocalName('../../etc/passwd'), 'etc_passwd');
    assert.equal(sanitizeLocalName('dir\\sub:file*name?.md'), 'dir_sub_file_name_.md');
    assert.equal(sanitizeLocalName('...'), 'untitled');
    assert.equal(sanitizeLocalName('正常标题 2026'), '正常标题 2026');
  });
});

describe('markdown helpers', () => {
  it('computes deterministic SHA-256 and rejects <Unsupported .../> tags', () => {
    assert.equal(sha256('hello'), '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    assert.doesNotThrow(() => assertNoUnsupportedTags('# Title\n\nNormal text'));
    assert.throws(
      () => assertNoUnsupportedTags('# Title\n<Unsupported type="attachment" />'),
      (err) => err instanceof TdocsError && err.code === 'UNSUPPORTED_MDX',
    );
  });

  it('uploads local relative images and downgrades external http(s) image URLs with warning', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-md-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'diagram.png'), Buffer.from([137, 80, 78, 71]));
      const uploads = [];
      const md = [
        '# Arch',
        '![System Diagram](./diagram.png)',
        '![Remote Logo](https://example.com/logo.png)',
        '![Missing](./missing.png)',
      ].join('\n');

      const out = await prepareMarkdownForSmartCanvas(md, {
        baseDir: tmpDir,
        uploadImage: async ({ fileName, base64 }) => {
          uploads.push({ fileName, base64 });
          return 'img_id_999';
        },
      });

      assert.equal(uploads.length, 1);
      assert.equal(uploads[0].fileName, 'diagram.png');
      assert.equal(uploads[0].base64, Buffer.from([137, 80, 78, 71]).toString('base64'));
      assert.ok(out.content.includes('![System Diagram](img_id_999)'));
      assert.ok(out.content.includes('[Remote Logo](https://example.com/logo.png)'));
      assert.ok(!out.content.includes('![Remote Logo](https://example.com/logo.png)'));
      assert.equal(out.warnings.length, 2); // external URL + missing local image
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('binary transfer (upload & export)', () => {
  it('performs 3-step upload (apply_upload -> COS PUT -> complete_upload -> query_task)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-up-'));
    let putBytes = null;
    const cosServer = http.createServer(async (req, res) => {
      if (req.method === 'PUT' && req.url === '/cos-upload') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        putBytes = Buffer.concat(chunks);
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => cosServer.listen(0, '127.0.0.1', r));
    const cosUrl = `http://127.0.0.1:${cosServer.address().port}/cos-upload`;

    try {
      const localFile = path.join(tmpDir, 'spec.docx');
      await fs.writeFile(localFile, Buffer.from('FAKE-DOCX-CONTENT'));

      let queryCalls = 0;
      const calls = [];
      const mockClient = {
        async callTool(name, args) {
          calls.push({ name, args });
          if (name === 'manage.apply_upload') {
            return {
              error_code: 0,
              task_id: 'task-up-1',
              obj_key: 'obj/spec.docx',
              upload_url: cosUrl,
            };
          }
          if (name === 'manage.complete_upload') {
            return {
              error_code: 0,
              task_id: 'task-up-1',
              status: 5,
              file_id: 'file-up-1',
              tencent_doc_url: 'https://docs.qq.com/aio/file-up-1',
            };
          }
          if (name === 'manage.query_task') {
            queryCalls += 1;
            if (queryCalls === 1) {
              return { error_code: 0, task_id: 'task-up-1', progress: 50 };
            }
            return {
              error_code: 0,
              task_id: 'task-up-1',
              progress: 100,
              file_id: 'file-smart-1',
              url: 'https://docs.qq.com/aio/file-smart-1',
            };
          }
          throw new Error(`Unexpected tool: ${name}`);
        },
      };

      const res = await uploadLocalFile(mockClient, {
        filePath: localFile,
        parentId: 'folder-1',
        toSmartCanvas: true,
        pollIntervalMs: 5,
      });

      assert.equal(putBytes.toString('utf8'), 'FAKE-DOCX-CONTENT');
      assert.equal(res.fileId, 'file-smart-1');
      assert.equal(res.url, 'https://docs.qq.com/aio/file-smart-1');
      assert.equal(calls[0].name, 'manage.apply_upload');
      assert.equal(calls[0].args.ext, 'docx');
      assert.equal(calls[0].args.parent_id, 'folder-1');
      assert.equal(calls[1].name, 'manage.complete_upload');
      assert.equal(calls[1].args.target_ext, 'smartcanvas');
    } finally {
      await new Promise((r) => cosServer.close(r));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('exports remote file and falls back cleanly when download URL is cookie-gated', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-exp-'));
    const dlServer = http.createServer((req, res) => {
      if (req.url === '/ok.pdf') {
        res.writeHead(200, { 'Content-Type': 'application/pdf' });
        res.end('%PDF-1.4-OK');
        return;
      }
      if (req.url === '/gated.pdf') {
        res.writeHead(403, { 'Content-Type': 'text/html' });
        res.end('<html>login required</html>');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => dlServer.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${dlServer.address().port}`;

    try {
      const makeMock = (dlPath) => ({
        async callTool(name) {
          if (name === 'manage.apply_download') return { error_code: 0, task_id: 'dl-1' };
          if (name === 'manage.query_task') {
            return { error_code: 0, task_id: 'dl-1', progress: 100, url: `${base}${dlPath}` };
          }
          throw new Error(name);
        },
      });

      const outPath = path.join(tmpDir, 'out.pdf');
      const okRes = await exportRemoteFile(makeMock('/ok.pdf'), {
        fileId: 'f1',
        format: 'pdf',
        outPath,
        pollIntervalMs: 5,
      });
      assert.equal(okRes.downloaded, true);
      assert.equal(await fs.readFile(outPath, 'utf8'), '%PDF-1.4-OK');

      const gatedRes = await exportRemoteFile(makeMock('/gated.pdf'), {
        fileId: 'f2',
        format: 'pdf',
        outPath: path.join(tmpDir, 'gated.pdf'),
        pollIntervalMs: 5,
      });
      assert.equal(gatedRes.downloaded, false);
      assert.equal(gatedRes.url, `${base}/gated.pdf`);
      assert.ok(gatedRes.note);
    } finally {
      await new Promise((r) => dlServer.close(r));
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
