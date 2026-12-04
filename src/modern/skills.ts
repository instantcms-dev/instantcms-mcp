import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';

/** Файл внутри каталога скилла, выставленный как MCP-ресурс. */
export interface SkillFile {
  /** `skill://<name>/<путь от корня скилла>`. */
  uri: string;
  /** Абсолютный путь на диске. */
  path: string;
  size: number;
  /** `sha256:<hex>`. */
  digest: string;
}

/** Один скилл, найденный в каталоге `skills/`. */
export interface SkillRecord {
  name: string;
  description: string;
  /** URI самого `SKILL.md`. */
  uri: string;
  dir: string;
  files: SkillFile[];
}

/** Каталог скиллов рядом с пакетом (репозиторий или распакованный npm-пакет). */
export function defaultSkillsRoot(): string {
  return resolve(__dirname, '..', '..', 'skills');
}

/** Разбирает YAML-frontmatter `SKILL.md`; остальное — тело. */
export function splitFrontmatter(text: string): {
  meta: Record<string, unknown>;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { meta: {}, body: text };
  try {
    const parsed: unknown = parseYaml(match[1]);
    return {
      meta: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {},
      body: text.slice(match[0].length),
    };
  } catch {
    return { meta: {}, body: text.slice(match[0].length) };
  }
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

function sha256(path: string): string {
  return `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

/**
 * Сканирует каталог скиллов.
 *
 * Ошибка чтения каталога не должна ронять сервер: сервер без скиллов просто не
 * объявляет расширение (проверяется выше по стеку).
 */
export function loadSkills(root: string = defaultSkillsRoot()): SkillRecord[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills: SkillRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    const skillPath = join(dir, 'SKILL.md');
    let text: string;
    try {
      text = readFileSync(skillPath, 'utf8');
    } catch {
      continue;
    }
    const { meta } = splitFrontmatter(text);
    const declared = typeof meta.name === 'string' && meta.name.length > 0 ? meta.name : entry.name;
    // Расширение требует kebab-case; всё остальное пропускаем, а не ломаем список.
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(declared)) continue;
    if (statSync(skillPath).size === 0) continue;
    const files: SkillFile[] = walkFiles(dir).map(path => ({
      uri: `skill://${declared}/${relative(dir, path).split(sep).join('/')}`,
      path,
      size: statSync(path).size,
      digest: sha256(path),
    }));
    skills.push({
      name: declared,
      description:
        typeof meta.description === 'string'
          ? meta.description
          : `Skill shipped by the InstantCMS MCP server: ${declared}`,
      uri: `skill://${declared}/SKILL.md`,
      dir,
      files,
    });
  }
  return skills.sort((left, right) => left.name.localeCompare(right.name));
}

/** Текстовые форматы, которые скилл-расширение отдаёт как `text`. */
const TEXT_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.ts',
  '.js',
  '.php',
  '.html',
  '.css',
  '.sql',
  '.sh',
]);

/** MIME по расширению — минимальный набор, остальное считается бинарным. */
function mimeOf(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'application/yaml';
  if (lower.endsWith('.html')) return 'text/html';
  if (lower.endsWith('.css')) return 'text/css';
  if (lower.endsWith('.js')) return 'text/javascript';
  if (lower.endsWith('.php')) return 'text/x-php';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

/** Содержимое одного файла скилла в форме `resources/read`. */
export function readSkillFile(
  skills: readonly SkillRecord[],
  uri: string
): { uri: string; mimeType: string; text?: string; blob?: string } | undefined {
  for (const skill of skills) {
    const file = skill.files.find(candidate => candidate.uri === uri);
    if (!file) continue;
    const mimeType = mimeOf(file.path);
    const extension = extname(file.path).toLowerCase();
    if (TEXT_EXTENSIONS.has(extension)) {
      return { uri, mimeType, text: readFileSync(file.path, 'utf8') };
    }
    return { uri, mimeType, blob: readFileSync(file.path).toString('base64') };
  }
  return undefined;
}
