const PATHS: Record<string, string> = {
  home: 'M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-8H9v8H4a1 1 0 0 1-1-1Z',
  history: 'M3 4v5h5M3 9a9 9 0 1 1 0 6m9-8v5l3 2',
  settings: 'M4 7h4m4 0h8M4 17h8m4 0h4M8 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M12 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  library: 'M4 4h4v16H4zM11 4h4v16h-4zM17.5 5l3-.6 3 14.6-3 .6z',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6',
  play: 'M6 4Q6 2 8 3L21 11Q22 12 21 13L8 21Q6 22 6 20Z',
  left: 'M15 6l-6 6 6 6',
  right: 'M9 6l6 6-6 6',
  down: 'M6 9l6 6 6-6',
  x: 'M6 6l12 12M6 18 18 6',
  check: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0m-13 0 3 3 5-6',
  swap: 'M7 4 3 8l4 4M3 8h14M17 20l4-4-4-4m4 4H7',
  alert: 'M12 4 2.5 20h19ZM12 10v4.5M12 17.5v.01',
  video: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0m-11-3.5 6 3.5-6 3.5Z',
  miss: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0m-12-3 6 6m0-6-6 6',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0m-9-4v4l3 2',
  back: 'M20 12H4m7-7-7 7 7 7',
  copy: 'M9 9h11v11H9ZM5 15H4V4h11v1',
  download: 'M12 4v11m-5-4 5 5 5-5M5 20h14',
  refresh: 'M20 5v5h-5M4 19v-5h5M5.6 9A8 8 0 0 1 20 10M18.4 15A8 8 0 0 1 4 14',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3',
  pin: 'M12 3v8m-5 0h10l-2 5H9ZM12 16v5',
  eyeoff:
    'M3 3l18 18M10.6 6.1A9.5 9.5 0 0 1 12 6c5 0 8.5 4 9.5 6a12 12 0 0 1-2.6 3.2M6.5 6.6A12 12 0 0 0 2.5 12c1 2 4.5 6 9.5 6 1.5 0 2.9-.4 4.1-.9M9.9 9.9a3 3 0 0 0 4.2 4.2',
  sliders: 'M4 7h4m4 0h8M4 17h8m4 0h4',
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  plug: 'M9 3v5m6-5v5M6 8h12v3a6 6 0 0 1-12 0ZM12 17v4',
  sparkle: 'M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2Z',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3A4 4 0 0 0 13 5.3l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1',
  theme: 'M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 3v18a9 9 0 0 0 0-18',
  logout: 'M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 8l-4 4 4 4M6 12h11',
};

export function Icon({
  name,
  className = '',
  fill = false,
}: {
  name: keyof typeof PATHS | string;
  className?: string;
  fill?: boolean;
}) {
  return (
    <svg className={`icon ${fill ? 'fill' : ''} ${className}`.trim()} viewBox="0 0 24 24" aria-hidden="true">
      <path
        d={PATHS[name] ?? ''}
        fillRule={name === 'theme' ? 'evenodd' : undefined}
        fill={name === 'theme' || fill ? 'currentColor' : undefined}
        stroke={name === 'theme' || fill ? 'none' : undefined}
      />
    </svg>
  );
}

export function Logo({ size }: { size?: number }) {
  return (
    <svg viewBox="0 0 40 36" width={size} aria-hidden="true">
      <path fill="#22bfca" d="M2 6Q2 0 8 3L29 15Q34 18 29 21L8 33Q2 36 2 30Z" />
      <path fill="#62f5bf" d="M11 6Q11 0 17 3L37 15Q42 18 37 21L17 33Q11 36 11 30Z" />
      <path fill="#073136" d="M11 9 25 17Q27 18 25 19L11 27Z" />
    </svg>
  );
}

/** Result class → icon, label and colour class. */
export const RESULT_META: Record<string, { icon: string; label: string }> = {
  preferred: { icon: 'check', label: 'Preferred' },
  fallback: { icon: 'swap', label: 'Fallback' },
  'youtube-only': { icon: 'video', label: 'YouTube only' },
  none: { icon: 'miss', label: 'None' },
  'provider-error': { icon: 'alert', label: 'Provider error' },
  partial: { icon: 'clock', label: 'No trailer yet' },
  'language-unknown': { icon: 'swap', label: 'Language unknown' },
};

export function ResultStatus({ result }: { result: string }) {
  const meta = RESULT_META[result] ?? RESULT_META['none']!;
  return (
    <span className={`status s-${result}`} data-result={result}>
      <Icon name={meta.icon} /> {meta.label}
    </span>
  );
}
