import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runCli } from '../src/cli.mjs';

function createMockMcp(handlers) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};

    if (body.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { protocolVersion: '2025-03-26', serverInfo: { name: 'mock-mcp', version: '1.0.0' } },
      }));
      return;
    }

    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            { name: 'manage.get_user_info', description: 'Get user info', inputSchema: { type: 'object', properties: {} } },
            { name: 'smartcanvas.read', description: 'Read SmartCanvas', inputSchema: { type: 'object', required: ['file_id'] } },
          ],
        },
      }));
      return;
    }

    if (body.method === 'tools/call') {
      const { name, arguments: args } = body.params;
      calls.push({ name, args });
      const handler = handlers[name];
      if (!handler) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { structuredContent: { error_code: 404, error_msg: `Unhandled tool ${name}` } },
        }));
        return;
      }
      const out = await handler(args, calls);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { structuredContent: out },
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/mcp`,
        calls,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function execCli(argv, env = {}) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    env: { ...process.env, ...env },
    stdout: (s) => { stdout += s; },
    stderr: (s) => { stderr += s; },
  });
  return { code, stdout, stderr };
}

describe('CLI commands end-to-end', () => {
  it('supports whoami and doctor without leaking raw token', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-cmd-'));
    const srv = await createMockMcp({
      'manage.get_user_info': () => ({ error_code: 0, nick: 'Alice', user_id: 'u-100' }),
    });
    const env = {
      TDOCS_CONFIG_DIR: tmpDir,
      TDOCS_ENDPOINT: srv.url,
      TDOCS_TOKEN: 'supersecrettoken9876543210',
    };

    try {
      const r1 = await execCli(['whoami', '--json'], env);
      assert.equal(r1.code, 0);
      const data1 = JSON.parse(r1.stdout);
      assert.equal(data1.nick, 'Alice');

      const r2 = await execCli(['doctor', '--json'], env);
      assert.equal(r2.code, 0);
      assert.ok(!r2.stdout.includes('supersecrettoken9876543210'));
      const data2 = JSON.parse(r2.stdout);
      assert.equal(data2.ok, true);
      assert.equal(data2.user.nick, 'Alice');
      assert.equal(data2.tokenMasked, 'supe****3210');
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-paginates ls inside shared space and sends exact search_file schema', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-ls-'));
    const srv = await createMockMcp({
      'manage.list_file': (args) => {
        if (args.offset === 0) {
          return {
            error_code: 0,
            finish: false,
            files: [{ file_id: 'f1', title: 'Doc 1', type: 8 }],
          };
        }
        return {
          error_code: 0,
          finish: true,
          files: [{ file_id: 'f2', title: 'Doc 2', type: 8 }],
        };
      },
      'manage.search_file': (args) => {
        assert.equal(args.pattern, '架构');
        assert.equal(args.tag_info.tag_type, 1);
        assert.equal(typeof args.sort_rules.sort_by, 'number');
        return { error_code: 0, total: 1, is_over: true, result: [{ file_id: 'f9', title: '架构文档' }] };
      },
    });
    const env = { TDOCS_CONFIG_DIR: tmpDir, TDOCS_ENDPOINT: srv.url, TDOCS_TOKEN: 'tok-ls' };

    try {
      const lsRes = await execCli(['ls', 'OExampleSpaceId123', '--all', '--json'], env);
      assert.equal(lsRes.code, 0);
      const lsData = JSON.parse(lsRes.stdout);
      assert.equal(lsData.files.length, 2);
      assert.equal(srv.calls[0].args.list_type, 1);
      assert.equal(srv.calls[0].args.parent_id, 'OExampleSpaceId123');

      const searchRes = await execCli(['search', '架构', '--json'], env);
      assert.equal(searchRes.code, 0);
      const searchData = JSON.parse(searchRes.stdout);
      assert.equal(searchData.result[0].file_id, 'f9');
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to create_file + overwrite_page when creating smartcanvas in shared space fails via create_smartcanvas_by_mdx', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-create-'));
    const mdFile = path.join(tmpDir, 'design.md');
    await fs.writeFile(mdFile, '# System Design\n\nHello team.', 'utf8');

    const srv = await createMockMcp({
      'smartcanvas.create_smartcanvas_by_mdx': () => ({
        error_code: 50001,
        error_msg: 'parent_id not personal folder',
      }),
      'manage.create_file': (args) => {
        assert.equal(args.type, 8);
        assert.equal(args.parent_id, 'SHARED_SPACE_1');
        return {
          error_code: 0,
          file_id: 'SMART_SHARED_1',
          doc_url: 'https://docs.qq.com/aio/SMART_SHARED_1',
        };
      },
      'smartcanvas.overwrite_page': (args) => {
        assert.equal(args.file_id, 'SMART_SHARED_1');
        assert.match(args.content, /# System Design/);
        return { error_code: 0, inserted_block_ids: ['b1'] };
      },
    });
    const env = { TDOCS_CONFIG_DIR: tmpDir, TDOCS_ENDPOINT: srv.url, TDOCS_TOKEN: 'tok-cr' };

    try {
      const res = await execCli(
        ['create', '--title', '项目设计', '--type', 'smartcanvas', '--from', mdFile, '--parent', 'SHARED_SPACE_1', '--json'],
        env,
      );
      assert.equal(res.code, 0);
      const data = JSON.parse(res.stdout);
      assert.equal(data.file_id, 'SMART_SHARED_1');
      assert.equal(data.fallbackUsed, true);
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('paginates smartcanvas.read and guards rm behind --yes', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-read-rm-'));
    const srv = await createMockMcp({
      'smartcanvas.read': (args) => {
        if (!args.next_token) {
          return { error_code: 0, content: '# Part 1\n', next_token: 'tok-p2' };
        }
        return { error_code: 0, content: 'Part 2', next_token: '' };
      },
      'manage.query_file_info': () => ({
        error_code: 0,
        file: { file_id: 'DOC1', title: 'To Delete' },
      }),
      'manage.delete_file': (args) => {
        assert.equal(args.file_id, 'DOC1');
        assert.equal(args.delete_type, 1);
        assert.equal(args.remove_type, 1);
        return { error_code: 0 };
      },
    });
    const env = { TDOCS_CONFIG_DIR: tmpDir, TDOCS_ENDPOINT: srv.url, TDOCS_TOKEN: 'tok-rr' };

    try {
      const readRes = await execCli(['read', 'DOC1', '--json'], env);
      assert.equal(readRes.code, 0);
      assert.equal(JSON.parse(readRes.stdout).content, '# Part 1\nPart 2');

      const rmDry = await execCli(['rm', 'DOC1', '--json'], env);
      assert.equal(rmDry.code, 0);
      assert.equal(JSON.parse(rmDry.stdout).dryRun, true);
      assert.equal(srv.calls.filter((c) => c.name === 'manage.delete_file').length, 0);

      const rmReal = await execCli(['rm', 'DOC1', '--yes', '--json'], env);
      assert.equal(rmReal.code, 0);
      assert.equal(JSON.parse(rmReal.stdout).deleted, true);
      assert.equal(srv.calls.filter((c) => c.name === 'manage.delete_file').length, 1);
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('read-modify-writes role-scoped file privileges without clobbering admin', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-share-'));
    let sentPrivilege = null;
    const srv = await createMockMcp({
      'manage.set_privilege': (args) => {
        assert.equal(args.file_id, 'DOC9');
        assert.equal(args.enter_rule, 0);
        return { error_code: 0 };
      },
      'manage.get_file_privilege': () => ({
        error_code: 0,
        file_id: 'DOC9',
        privilege: {
          watermark_enabled: false,
          viewer: { can_comment: true, can_copy: true, can_create_duplicate: true, can_download: true, can_print: true },
          editor: { can_comment: true, can_copy: true, can_create_duplicate: true, can_download: true, can_print: true },
          admin: { can_comment: true, can_copy: true, can_create_duplicate: true, can_download: true, can_print: true },
        },
      }),
      'manage.set_file_privilege': (args) => {
        sentPrivilege = args.privilege;
        return { error_code: 0, file_id: 'DOC9', privilege: args.privilege };
      },
    });
    const env = { TDOCS_CONFIG_DIR: tmpDir, TDOCS_ENDPOINT: srv.url, TDOCS_TOKEN: 'tok-sh' };

    try {
      const res = await execCli(
        ['share', 'set', 'DOC9', '--enter-rule', 'edit', '--download', 'off', '--watermark', 'on', '--json'],
        env,
      );
      assert.equal(res.code, 0);
      assert.equal(sentPrivilege.watermark_enabled, true);
      assert.equal(sentPrivilege.viewer.can_download, false);
      assert.equal(sentPrivilege.editor.can_download, false);
      assert.equal(sentPrivilege.viewer.can_copy, true);
      assert.equal(sentPrivilege.admin.can_download, true);
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports tools/schema/call escape hatch and space/wiki commands', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-tools-'));
    const srv = await createMockMcp({
      'manage.list_file': () => ({ error_code: 0, finish: true, files: [{ file_id: 'SP1', title: '全员团队' }] }),
      'collaboration.list_members': () => ({ error_code: 0, members: [{ name: 'Alice', role: 'admin' }] }),
      'space.query_space_list': () => ({ error_code: 0, has_next: false, spaces: [{ space_id: 'W1', title: '知识库' }] }),
      'manage.get_user_info': () => ({ error_code: 0, nick: 'Alice' }),
    });
    const env = { TDOCS_CONFIG_DIR: tmpDir, TDOCS_ENDPOINT: srv.url, TDOCS_TOKEN: 'tok-t' };

    try {
      const tRes = await execCli(['tools', 'smartcanvas', '--json'], env);
      assert.equal(tRes.code, 0);
      assert.equal(JSON.parse(tRes.stdout).tools.length, 1);

      const scRes = await execCli(['schema', 'smartcanvas.read', '--json'], env);
      assert.equal(scRes.code, 0);
      assert.equal(JSON.parse(scRes.stdout).name, 'smartcanvas.read');

      const cRes = await execCli(['call', 'manage.get_user_info', '--json', '{}'], env);
      assert.equal(cRes.code, 0);
      assert.equal(JSON.parse(cRes.stdout).nick, 'Alice');

      const spRes = await execCli(['space', 'list', '--json'], env);
      assert.equal(spRes.code, 0);
      assert.equal(JSON.parse(spRes.stdout).spaces[0].file_id, 'SP1');

      const wkRes = await execCli(['wiki', 'list', '--json'], env);
      assert.equal(wkRes.code, 0);
      assert.equal(JSON.parse(wkRes.stdout).spaces[0].space_id, 'W1');
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('prints version for --version, formats display_name for space members, and cleans tool descriptions', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tdocs-fmt-'));
    const srv = await createMockMcp({
      'collaboration.list_members': () => ({
        error_code: 0,
        members: [
          { id: '1', display_name: 'Alice', is_admin: true, is_creator: true, type: 14 },
          { id: '2', display_name: 'Acme Org', is_admin: false, type: 13 },
        ],
      }),
    });
    const env = { TDOCS_CONFIG_DIR: tmpDir, TDOCS_ENDPOINT: srv.url, TDOCS_TOKEN: 'tok-fmt' };

    try {
      const vRes = await execCli(['--version'], env);
      assert.equal(vRes.code, 0);
      assert.equal(vRes.stdout.trim(), '0.1.0');

      const mRes = await execCli(['space', 'members', 'SP1'], env);
      assert.equal(mRes.code, 0);
      assert.match(mRes.stdout, /Alice/);
      assert.match(mRes.stdout, /admin/);
      assert.match(mRes.stdout, /Acme Org/);

      const skillDst = path.join(tmpDir, 'installed-skill');
      const skRes = await execCli(['skill', 'install', '--target', skillDst, '--json'], env);
      assert.equal(skRes.code, 0);
      const installedMd = await fs.readFile(path.join(skillDst, 'SKILL.md'), 'utf8');
      assert.match(installedMd, /name: tencent-docs/);
      const installedRef = await fs.readFile(path.join(skillDst, 'references', 'commands.md'), 'utf8');
      assert.match(installedRef, /tdocs sync push/);
    } finally {
      await srv.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
