export function Sparkline({
  values,
  height = 44,
  color = 'var(--accent)',
  label,
}: {
  values: Array<number | null>;
  height?: number;
  color?: string;
  label: string;
}) {
  const numeric = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (numeric.length < 2) {
    return (
      <div
        aria-label={label}
        style={{
          height,
          display: 'flex',
          alignItems: 'center',
          fontSize: 12,
          color: 'var(--ink-subtle)',
        }}
      >
        Collecting samples…
      </div>
    );
  }

  const width = 220;
  const maxVal = Math.max(...numeric, 1);
  const minVal = Math.min(...numeric, 0);
  const span = Math.max(maxVal - minVal, 1);

  const points = values
    .map((val, idx) => {
      if (val === null || !Number.isFinite(val)) return null;
      const x = (idx / Math.max(values.length - 1, 1)) * width;
      const y = height - 4 - ((val - minVal) / span) * (height - 8);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .filter((p): p is string => p !== null);

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${width} ${height}`}
      style={{ width: '100%', height, display: 'block' }}
      preserveAspectRatio="none"
    >
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="2"
        strokeLinejoin="round"
        strokeLinecap="round"
        points={points.join(' ')}
      />
    </svg>
  );
}
