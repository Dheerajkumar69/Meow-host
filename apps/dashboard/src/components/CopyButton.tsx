import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

export function CopyButton({
  value,
  label = 'Copy',
  size = 'sm',
}: {
  value: string;
  label?: string;
  size?: 'sm' | 'default';
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable; do not claim copy succeeded.
    }
  };

  return (
    <button
      type="button"
      className={`btn${size === 'sm' ? ' btn-sm' : ''}`}
      onClick={() => void handleCopy()}
      aria-label={copied ? 'Copied' : `${label}`}
    >
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      <span>{copied ? 'Copied' : label}</span>
    </button>
  );
}
