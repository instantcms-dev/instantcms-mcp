#!/usr/bin/env node
/**
 * E2E-проверка публикуемого npm-пакета.
 *
 * `npm run check` и jest тестируют исходники, а пользователям доставляется
 * tarball, собранный из `dist/` по `files` в package.json. Ошибки packaging
 * (забытый файл, сломанный bin) ловятся только пользователями. Этот скрипт
 * воспроизводит путь пользователя целиком:
 *
 *   1. npm run build + npm pack
 *   2. npm install <tarball> в чистую временную папку (с реальным
 *      разрешением зависимостей из registry)
 *   3. spawn бинаря из node_modules/.bin
 *   4. JSON-RPC initialize → проверка serverInfo
 *   5. notifications/initialized → tools/list → проверка инструментария
 *
 * Выход: 0 — успех, 1 — провал. Запуск: npm run test:package.
 */

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function log(step, message) {
  console.log(`[e2e-package] ${step}: ${message}`);
}

function fail(step, message) {
  console.error(`[e2e-package] FAIL ${step}: ${message}`);
  process.exit(1);
}

function run(cmd, args, cwd) {
  const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  if (result.status !== 0) {
    console.error(result.stdout);
    console.error(result.stderr);
    fail(cmd, `exit ${result.status}`);
  }
  return result.stdout;
}

/**
 * Обменивается одним JSON-RPC запросом с процессом по stdio.
 * Накапливает stdout, ищет строку с "id":<id>.
 */
async function exchange(child, request, id, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let pending = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`таймаут ожидания ответа id=${id}`));
    }, timeoutMs);

    const onData = chunk => {
      pending += chunk.toString('utf8');
      for (const line of pending.split('\n')) {
        if (!line.trim().startsWith('{')) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === id) {
          cleanup();
          resolve(message);
          return;
        }
      }
    };

    const onError = err => {
      cleanup();
      reject(err);
    };

    function cleanup() {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stdout.off('error', onError);
    }

    child.stdout.on('data', onData);
    child.stdout.on('error', onError);
    child.stdin.write(JSON.stringify(request) + '\n');
  });
}

/**
 * Поднимает установленный бинарь и проходит initialize.
 * Возвращает процесс, готовый принимать tools/*.
 */
async function spawnServer(bin, env, label) {
  log('spawn', label);
  const child = spawn(process.execPath, [bin], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  child.stderr.on('data', d => process.stderr.write(`[server] ${d}`));

  const initResponse = await exchange(
    child,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'e2e-package', version: '0.0.0' },
      },
    },
    1
  );

  if (initResponse.error) fail('initialize', JSON.stringify(initResponse.error));
  const serverInfo = initResponse.result?.serverInfo ?? {};
  if (serverInfo.name !== 'instantcms-mcp') {
    fail('initialize', `serverInfo.name = ${serverInfo.name}`);
  }
  log(
    'initialize',
    `ok: ${serverInfo.name}@${serverInfo.version}, protocol ${initResponse.result.protocolVersion}`
  );

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return child;
}

async function main() {
  log('build', 'npm run build');
  run(NPM, ['run', 'build'], root);

  log('pack', 'сборка tarball');
  const packOut = run(NPM, ['pack', '--json'], root);
  const packInfo = JSON.parse(packOut);
  const tarballPath = path.join(root, packInfo[0].filename);
  const files = packInfo[0].files.map(f => f.path);

  // Проверка содержимого: files-конфиг package.json действительно кладёт в
  // пакет всё, что нужно бинарю и пользователям.
  for (const required of [
    'dist/index.js',
    'dist/server.js',
    'README.md',
    'LICENSE',
    // Скиллы — часть контракта modern-режима: без них skills/list и
    // resources/read вернут пустой каталог у пользователя, хотя тесты на
    // исходниках зелёные.
    'skills/instantcms-addon/SKILL.md',
    'skills/instantcms-site-build/SKILL.md',
  ]) {
    if (!files.includes(required)) fail('pack', `в tarball нет ${required}`);
  }
  log('pack', `${files.length} файлов, ${packInfo[0].size} байт`);

  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'icms-mcp-e2e-'));
  try {
    fs.writeFileSync(
      path.join(projectDir, 'package.json'),
      JSON.stringify({ name: 'e2e-smoke', private: true }, null, 2)
    );

    log('install', 'npm install tarball (реальное разрешение зависимостей)');
    run(NPM, ['install', '--no-audit', '--no-fund', tarballPath], projectDir);

    const bin = path.join(projectDir, 'node_modules', '.bin', 'instantcms-mcp');
    if (!fs.existsSync(bin)) fail('install', `бинарь не установлен: ${bin}`);

    const child = await spawnServer(bin, {}, 'tools mode');

    const toolsResponse = await exchange(
      child,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      },
      2
    );

    if (toolsResponse.error) fail('tools/list', JSON.stringify(toolsResponse.error));
    const tools = toolsResponse.result?.tools ?? [];
    const names = new Set(tools.map(t => t.name));
    if (tools.length < 100) fail('tools/list', `инструментов ${tools.length} < 100`);
    for (const expected of ['get_server_capabilities', 'maria_execute_query', 'scaffold_addon']) {
      if (!names.has(expected)) fail('tools/list', `нет инструмента ${expected}`);
    }
    log('tools/list', `ok: ${tools.length} инструментов`);

    const callResponse = await exchange(
      child,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_project_health', arguments: {} },
      },
      3
    );

    if (callResponse.error || callResponse.result?.isError) {
      fail('tools/call', JSON.stringify(callResponse.error ?? callResponse.result));
    }
    log('tools/call', 'ok: get_project_health');

    child.kill();

    // Режим code: главный риск упаковки — WASM песочницы грузится динамическим
    // import() уже из установленного пакета. Проверяем это на реальном tarball.
    const codeChild = await spawnServer(bin, { INSTANTCMS_MCP_MODE: 'code' }, 'code mode');

    const codeTools = await exchange(
      codeChild,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
      },
      2
    );

    if (codeTools.error) fail('code tools/list', JSON.stringify(codeTools.error));
    const codeNames = (codeTools.result?.tools ?? []).map(t => t.name).sort();
    const expectedCode = ['api_help', 'get_server_capabilities', 'run_code'];
    if (JSON.stringify(codeNames) !== JSON.stringify(expectedCode)) {
      fail(
        'code tools/list',
        `ожидались ${expectedCode.join(', ')}, получено ${codeNames.join(', ')}`
      );
    }
    log('code tools/list', `ok: ${codeNames.join(', ')}`);

    const runResponse = await exchange(
      codeChild,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'run_code',
          arguments: {
            code: "const hooks = await instantcms.list_hooks({ limit: 2 }); console.log('hooks', hooks.total, Object.keys(hooks.hooks[0]).join(','));",
          },
        },
      },
      3
    );

    if (runResponse.error || runResponse.result?.isError) {
      fail('code run_code', JSON.stringify(runResponse.error ?? runResponse.result));
    }
    const runPayload = JSON.parse(runResponse.result.content?.[0]?.text ?? '{}');
    if (!/^hooks \d+ name,type,category$/.test(runPayload.output ?? '')) {
      fail('code run_code', `неожиданный вывод: ${JSON.stringify(runPayload.output)}`);
    }
    if (!Array.isArray(runPayload.calls) || runPayload.calls.length !== 1) {
      fail('code run_code', 'журнал вызовов не заполнен');
    }
    log('code run_code', `ok: ${runPayload.output}`);

    const denyResponse = await exchange(
      codeChild,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'run_code',
          arguments: { code: 'await instantcms.maria_execute_query({ sql: "SELECT 1" });' },
        },
      },
      4
    );
    const denyPayload = JSON.parse(denyResponse.result.content?.[0]?.text ?? '{}');
    if (!String(denyPayload.error?.message ?? '').includes('режиме tools')) {
      fail('code deny', `write-инструмент не отбит: ${JSON.stringify(denyPayload.error)}`);
    }
    log('code deny', 'ok: write-инструмент недоступен');

    codeChild.kill();

    // Режим modern (ревизия 2026-07-28): вместо initialize — server/discover,
    // рядом с инструментами живут skills и resources. Проверяем на tarball,
    // потому что каталог skills/ ищется относительно корня установленного
    // пакета, а не каталога запуска.
    log('spawn', 'modern mode');
    const modernChild = spawn(process.execPath, [bin, '--modern'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    modernChild.stderr.on('data', d => process.stderr.write(`[modern] ${d}`));

    const discover = await exchange(
      modernChild,
      { jsonrpc: '2.0', id: 1, method: 'server/discover' },
      1
    );
    if (discover.error) fail('modern server/discover', JSON.stringify(discover.error));
    const supported = discover.result?.supportedVersions ?? [];
    if (!supported.includes('2026-07-28')) {
      fail('modern server/discover', `supportedVersions=${JSON.stringify(supported)}`);
    }
    log('modern server/discover', `ok: ${supported.join(', ')}`);

    const skillsResponse = await exchange(
      modernChild,
      { jsonrpc: '2.0', id: 2, method: 'skills/list' },
      2
    );
    if (skillsResponse.error) fail('modern skills/list', JSON.stringify(skillsResponse.error));
    const skills = skillsResponse.result?.skills ?? [];
    if (skills.length < 10) fail('modern skills/list', `скиллов ${skills.length} < 10`);
    if (!skills.some(skill => skill.frontmatter?.name === 'instantcms-site-build')) {
      fail('modern skills/list', 'нет instantcms-site-build');
    }
    log('modern skills/list', `ok: ${skills.length} скиллов`);

    const templatesResponse = await exchange(
      modernChild,
      { jsonrpc: '2.0', id: 3, method: 'resources/templates/list' },
      3
    );
    const templates = templatesResponse.result?.resourceTemplates ?? [];
    if (templates.length !== 2) {
      fail('modern resources/templates/list', `шаблонов ${templates.length}, ожидалось 2`);
    }
    log('modern resources/templates/list', `ok: ${templates.length} шаблона`);

    const skillRead = await exchange(
      modernChild,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'resources/read',
        params: { uri: 'skill://instantcms-site-build/SKILL.md' },
      },
      4
    );
    if (skillRead.error) fail('modern resources/read', JSON.stringify(skillRead.error));
    const skillText = skillRead.result?.contents?.[0]?.text ?? '';
    if (!skillText.includes('name: instantcms-site-build')) {
      fail('modern resources/read', 'SKILL.md не прочитан из tarball');
    }
    log('modern resources/read', `ok: ${skillText.length} символов`);

    modernChild.kill();
    console.log('[e2e-package] OK: пакет устанавливается, стартует и отвечает по контракту MCP');
  } catch (err) {
    fail('e2e', err instanceof Error ? err.message : String(err));
  } finally {
    fs.rmSync(tarballPath, { force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
}

main();
