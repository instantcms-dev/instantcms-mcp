import { createInterface } from 'node:readline';

import { logger } from '../utils/logger.js';
import type { CreateServerOptions } from '../server.js';
import { ModernServer, type JsonRpcRequest, type JsonRpcResponse } from './server.js';

/** Результат разбора одной строки stdin. */
export type DecodedLine =
  | { kind: 'skip' }
  | { kind: 'request'; request: JsonRpcRequest }
  | { kind: 'error'; response: JsonRpcResponse };

/**
 * Разбирает строку stdio в JSON-RPC сообщение.
 *
 * Ошибки кадра (невалидный JSON, batch-массив, не объект) не проглатываются:
 * клиент получает ответ по JSON-RPC, иначе он ждёт до таймаута и не понимает,
 * почему сервер молчит.
 */
export function decodeLine(line: string): DecodedLine {
  const trimmed = line.trim();
  if (trimmed === '') return { kind: 'skip' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      kind: 'error',
      response: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'parse error: строка не является JSON' },
      },
    };
  }

  if (Array.isArray(parsed)) {
    return {
      kind: 'error',
      response: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'batch requests are not supported' },
      },
    };
  }

  if (parsed === null || typeof parsed !== 'object') {
    return {
      kind: 'error',
      response: {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'invalid request: ожидается JSON-объект' },
      },
    };
  }

  return { kind: 'request', request: parsed as JsonRpcRequest };
}

/**
 * Stdio-цикл modern-режима: одна JSON-RPC строка на сообщение, без
 * `initialize` и без состояния между запросами.
 *
 * Ответы пишутся строго по одному, в порядке поступления запросов: сервер и его
 * инструменты могут обращаться к базе и файлам, и перемешивание ответов сделало
 * бы диагностику невозможной.
 */
export async function startModernStdioServer(options: CreateServerOptions = {}): Promise<void> {
  const server = new ModernServer(options);
  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  let queue: Promise<void> = Promise.resolve();

  lines.on('line', line => {
    const decoded = decodeLine(line);
    if (decoded.kind === 'skip') return;

    if (decoded.kind === 'error') {
      // Через ту же очередь, что и обычные ответы: порядок строк на stdout
      // должен совпадать с порядком запросов.
      queue = queue.then(async () => {
        process.stdout.write(`${JSON.stringify(decoded.response)}\n`);
      });
      return;
    }

    queue = queue
      .then(async () => {
        const response = await server.handle(decoded.request);
        if (response !== undefined) process.stdout.write(`${JSON.stringify(response)}\n`);
      })
      .catch(error => {
        logger.error('modern: сбой обработки запроса', error);
      });
  });

  await new Promise<void>(resolve => lines.on('close', resolve));
  await queue;
}
