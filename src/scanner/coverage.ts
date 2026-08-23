import type { SkippedFile } from './collector.ts';
import type { JudgeCoverage } from '../analyzer/judge.ts';
import type { CoverageSummary, Finding } from '../rules/types.ts';
import { L } from '../i18n/index.ts';

/**
 * 판정 커버리지 리포팅.
 *
 * 스캐너에는 파일이 judge 까지 도달하지 못하는 경로가 세 개 있다 —
 * 수집 단계의 크기 초과 / 바이너리 탈락, 그리고 번들링 단계의 컨텍스트 예산 소진.
 * 세 경로 모두 원래 조용히 버려졌기 때문에 `filesScanned` 만 보면 전부 판정된
 * 것처럼 보였다. high surface 파일이 여기 걸리면 곧 미탐이므로, 판정 결과와
 * 같은 채널(finding)로 노출한다.
 *
 * severity 는 MEDIUM 이하로 고정한다. 이건 "악성" 판정이 아니라 "판정하지 못했다"
 * 는 관측 결과이므로 verdict(CRITICAL/HIGH 기준) 를 뒤집어선 안 된다.
 */

const SAMPLE_LIMIT = 5;

export function summarizeCoverage(skipped: SkippedFile[], coverage: JudgeCoverage): CoverageSummary {
  return {
    judged: coverage.judged.length,
    truncated: coverage.truncated.length,
    omitted: coverage.omitted.length,
    skipped: skipped.filter(s => s.surface === 'high').length,
  };
}

export function buildCoverageFindings(skipped: SkippedFile[], coverage: JudgeCoverage): Finding[] {
  const out: Finding[] = [];

  if (coverage.omitted.length > 0) {
    out.push({
      severity: 'MEDIUM',
      ruleId: 'PH-COV-001',
      source: 'meta',
      surface: 'high',
      filePath: '(coverage)',
      snippet: sample(coverage.omitted),
      description: L(
        `${coverage.omitted.length} install-surface file(s) never reached the judge because the context budget ran out. ` +
          'They were not analyzed, so a malicious payload in them would go undetected. ' +
          'Re-run after removing unrelated bulk from the plugin, or inspect these files manually.',
        `install attack surface 파일 ${coverage.omitted.length}개가 컨텍스트 예산 소진으로 judge 에 전달되지 않았습니다. ` +
          '분석되지 않았으므로 이 파일에 악성 페이로드가 있어도 탐지되지 않습니다. ' +
          '플러그인에서 무관한 대용량 파일을 제거하고 재실행하거나 해당 파일을 직접 확인하세요.',
      ),
    });
  }

  const sizeSkipped = skipped.filter(s => s.surface === 'high' && s.reason === 'size');
  if (sizeSkipped.length > 0) {
    out.push({
      severity: 'MEDIUM',
      ruleId: 'PH-COV-002',
      source: 'meta',
      surface: 'high',
      filePath: '(coverage)',
      snippet: sample(sizeSkipped.map(s => `${s.filePath} (${formatBytes(s.sizeBytes)})`)),
      description: L(
        `${sizeSkipped.length} install-surface file(s) exceeded the per-file collection limit and were never read. ` +
          'An oversized auto-loaded file is itself suspicious — padding a file past the scanner limit is a known evasion. Inspect manually.',
        `install attack surface 파일 ${sizeSkipped.length}개가 파일 크기 제한을 초과해 아예 읽히지 않았습니다. ` +
          '자동 로드되는 파일이 비정상적으로 큰 것 자체가 의심 신호이며, 스캐너 한계를 넘기는 padding 은 알려진 회피 수법입니다. 직접 확인하세요.',
      ),
    });
  }

  const binarySkipped = skipped.filter(s => s.surface === 'high' && s.reason === 'binary');
  if (binarySkipped.length > 0) {
    out.push({
      severity: 'MEDIUM',
      ruleId: 'PH-COV-003',
      source: 'meta',
      surface: 'high',
      filePath: '(coverage)',
      snippet: sample(binarySkipped.map(s => s.filePath)),
      description: L(
        `${binarySkipped.length} install-surface file(s) contain binary data and were skipped. ` +
          'A file the agent auto-loads should be text; binary content in that position may be a packed payload. Inspect manually.',
        `install attack surface 파일 ${binarySkipped.length}개가 바이너리로 판정되어 검사에서 제외되었습니다. ` +
          '에이전트가 자동 로드하는 파일은 텍스트여야 정상이며, 이 위치의 바이너리는 패킹된 페이로드일 수 있습니다. 직접 확인하세요.',
      ),
    });
  }

  if (coverage.truncated.length > 0) {
    out.push({
      severity: 'LOW',
      ruleId: 'PH-COV-004',
      source: 'meta',
      surface: 'high',
      filePath: '(coverage)',
      snippet: sample(coverage.truncated),
      description: L(
        `${coverage.truncated.length} install-surface file(s) were sent to the judge only partially (head of file). ` +
          'Content past the cut-off was not analyzed — instructions planted at the end of a long file would be missed.',
        `install attack surface 파일 ${coverage.truncated.length}개가 앞부분만 judge 에 전달되었습니다. ` +
          '잘린 뒤쪽은 분석되지 않았으므로, 긴 파일 끝에 심어둔 지시문은 놓칠 수 있습니다.',
      ),
    });
  }

  return out;
}

function sample(paths: string[]): string {
  const head = paths.slice(0, SAMPLE_LIMIT).join(', ');
  const rest = paths.length - SAMPLE_LIMIT;
  return rest > 0 ? `${head} (+${rest})` : head;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
