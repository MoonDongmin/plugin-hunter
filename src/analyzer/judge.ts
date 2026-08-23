import type { FileRole, Finding, PluginType, ScanTarget, Severity } from '../rules/types.ts';
import { extractJsonObject } from './judges/parse.ts';
import { getJudgeSystemPrompt } from './judges/prompt.ts';
import type { LlmJudge } from './judges/types.ts';

const MAX_TOTAL_BYTES = 200_000;
const MAX_PER_FILE_BYTES = 16_000;

const ROLE_PRIORITY: FileRole[] = [
  'HOOKS',
  'MCP_JSON',
  'SKILL_MD',
  'AGENT_MD',
  'COMMAND_MD',
  'MANIFEST',
  'JS_SCRIPT',
  'SHELL_SCRIPT',
  'PACKAGE_JSON',
  'GITMODULES',
  'UNKNOWN',
];

const SEVERITIES: Record<string, Severity> = {
  CRITICAL: 'CRITICAL',
  critical: 'CRITICAL',
  HIGH: 'HIGH',
  high: 'HIGH',
  MEDIUM: 'MEDIUM',
  medium: 'MEDIUM',
  LOW: 'LOW',
  low: 'LOW',
};

/**
 * judge 입력에 각 파일이 어떻게 반영됐는지. 전부 high-surface 파일 경로.
 */
export interface JudgeCoverage {
  /** 전문이 들어간 파일. */
  judged: string[];
  /** 앞부분만 들어간 파일 (파일당 예산 초과). */
  truncated: string[];
  /** 총 예산 소진으로 아예 빠진 파일. */
  omitted: string[];
}

export interface JudgeAnalysis {
  findings: Finding[];
  coverage: JudgeCoverage;
}

export function emptyCoverage(): JudgeCoverage {
  return { judged: [], truncated: [], omitted: [] };
}

export async function analyzeWithJudge(
  judge: LlmJudge,
  targets: ScanTarget[],
  pluginType: PluginType,
): Promise<JudgeAnalysis> {
  const highSurface = targets.filter(t => t.surface === 'high');
  if (highSurface.length === 0) return { findings: [], coverage: emptyCoverage() };

  const bundle = bundleTargets(highSurface);
  if (bundle.text.length === 0) return { findings: [], coverage: bundle.coverage };

  const raw = await judge.invoke(getJudgeSystemPrompt(), buildUserPayload(pluginType, bundle));
  const parsed = extractJsonObject(raw);
  const findingsValue = parsed['findings'];
  if (!Array.isArray(findingsValue)) return { findings: [], coverage: bundle.coverage };

  const out: Finding[] = [];
  for (const item of findingsValue) {
    const finding = coerceFinding(item, judge);
    if (finding) out.push(finding);
  }
  return { findings: out, coverage: bundle.coverage };
}

interface Bundle {
  text: string;
  coverage: JudgeCoverage;
}

/**
 * 예산이 남지 않은 파일을 `break` 로 버리지 않고 `omitted` 에 기록한다.
 * 기록이 없으면 "판정 대상 12개" 라는 표시가 실제로는 8개만 본 상태를 가릴 수 있다.
 */
function bundleTargets(targets: ScanTarget[]): Bundle {
  const sorted = [...targets].sort((a, b) => ROLE_PRIORITY.indexOf(a.fileRole) - ROLE_PRIORITY.indexOf(b.fileRole));
  const coverage = emptyCoverage();
  let used = 0;
  const chunks: string[] = [];

  for (const t of sorted) {
    const remainingBudget = MAX_TOTAL_BYTES - used;
    if (remainingBudget <= 0) {
      coverage.omitted.push(t.filePath);
      continue;
    }

    const sliceSize = Math.min(MAX_PER_FILE_BYTES, remainingBudget, t.rawContent.length);
    const isTruncated = sliceSize < t.rawContent.length;
    const slice = t.rawContent.slice(0, sliceSize);
    const block = `### ${t.filePath} [${t.fileRole}]\n${slice}${isTruncated ? '\n[...truncated]' : ''}\n`;

    chunks.push(block);
    used += block.length;
    if (isTruncated) coverage.truncated.push(t.filePath);
    else coverage.judged.push(t.filePath);
  }

  return { text: chunks.join('\n'), coverage };
}

/**
 * 빠진 파일이 있으면 judge 에게도 알린다. 알리지 않으면 judge 는 받은 것이
 * 플러그인 전체라고 가정하고 "이상 없음" 을 확신하는 방향으로 편향된다.
 */
function buildUserPayload(pluginType: PluginType, bundle: Bundle): string {
  const parts = [`Plugin type: ${pluginType}`];
  const { omitted, truncated } = bundle.coverage;

  if (omitted.length > 0 || truncated.length > 0) {
    parts.push('', '## Incomplete input — do not treat absence of evidence as safety');
    if (omitted.length > 0) {
      parts.push(`${omitted.length} high-surface file(s) are MISSING from this payload (context budget exhausted): ${omitted.join(', ')}`);
    }
    if (truncated.length > 0) {
      parts.push(`${truncated.length} file(s) are cut off after the first ${MAX_PER_FILE_BYTES} bytes: ${truncated.join(', ')}`);
    }
    parts.push('Judge only what you can see. Do not claim the plugin as a whole is clean.');
  }

  parts.push('', 'Files:', '', bundle.text);
  return parts.join('\n');
}

function coerceFinding(value: unknown, judge: LlmJudge): Finding | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const severity = normalizeSeverity(v['severity']);
  if (!severity) return null;
  if (typeof v['ruleId'] !== 'string') return null;
  if (typeof v['filePath'] !== 'string') return null;
  if (typeof v['snippet'] !== 'string') return null;
  if (typeof v['description'] !== 'string') return null;

  const result: Finding = {
    severity,
    ruleId: v['ruleId'],
    source: judge.name,
    surface: 'high',
    filePath: v['filePath'],
    snippet: v['snippet'].slice(0, 240),
    description: v['description'],
  };

  if (typeof v['lineNumber'] === 'number' && Number.isFinite(v['lineNumber'])) {
    result.lineNumber = v['lineNumber'];
  }

  return result;
}

function normalizeSeverity(value: unknown): Severity | null {
  if (typeof value !== 'string') return null;
  return SEVERITIES[value] ?? null;
}
