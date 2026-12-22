type LogSectionId = 'request' | 'providers' | 'candidates' | 'selection' | 'result';
type LogTone = 'selected' | 'dropped' | 'failed' | 'warn' | 'info';

export interface LogLine {
  text: string;
  tone: LogTone;
  /** Short word for the marker, so colour is never the only signal. */
  marker?: string;
}

export interface LogSection {
  id: LogSectionId;
  title: string;
  lines: LogLine[];
}

const TITLES: Record<LogSectionId, string> = {
  request: 'Request',
  providers: 'Providers',
  candidates: 'Candidates',
  selection: 'Selection',
  result: 'Result',
};

function sectionOf(line: string): LogSectionId | undefined {
  if (/^\S+ req=/.test(line) || line.startsWith('ids ')) return 'request';
  if (line.startsWith('provider ') || line.startsWith('  note ')) return 'providers';
  if (line.startsWith('cand ')) return 'candidates';
  if (line.startsWith('select ')) return 'selection';
  if (line.startsWith('result ')) return 'result';
  return undefined;
}

function toneOf(line: string): Pick<LogLine, 'tone' | 'marker'> {
  if (/ -> selected\b/.test(line)) return { tone: 'selected', marker: 'selected' };
  if (/ -> dropped\b/.test(line)) return { tone: 'dropped', marker: 'dropped' };
  if (/^provider \S+ provider_failed\b/.test(line)) return { tone: 'failed', marker: 'failed' };
  if (/^provider \S+ timeout\b/.test(line)) return { tone: 'failed', marker: 'timeout' };
  if (/^result (provider-error|partial)\b/.test(line)) return { tone: 'failed', marker: 'incomplete' };
  if (/^result (preferred|fallback)\b/.test(line)) return { tone: 'selected', marker: 'delivered' };
  if (/^ids warning|^ {2}note \S+ warning:/.test(line)) return { tone: 'warn', marker: 'warning' };
  return { tone: 'info' };
}

/** Splits the decision log into its sections and classifies every line (selected / dropped / failed / warning). */
export function parseLog(text: string): LogSection[] {
  const sections = new Map<LogSectionId, LogSection>();
  let current: LogSectionId = 'request';
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    current = sectionOf(raw) ?? current;
    let section = sections.get(current);
    if (!section) {
      section = { id: current, title: TITLES[current], lines: [] };
      sections.set(current, section);
    }
    section.lines.push({ text: raw.trimEnd(), ...toneOf(raw) });
  }
  return (Object.keys(TITLES) as LogSectionId[]).flatMap((id) => sections.get(id) ?? []);
}

export const countDropped = (sections: LogSection[]): number =>
  sections.reduce((n, s) => n + s.lines.filter((l) => l.tone === 'dropped').length, 0);
