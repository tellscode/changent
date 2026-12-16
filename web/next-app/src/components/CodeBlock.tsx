import { CopyButton } from './CopyButton';

export function CodeBlock({ code, language, label }: { code: string; language?: string; label?: string }) {
  return (
    <figure className="code-figure">
      <figcaption className="code-caption">
        <span>{label ?? language ?? 'Code'}</span>
        <CopyButton code={code} />
      </figcaption>
      <pre className="code-block" tabIndex={0} aria-label={label ?? `${language ?? 'code'} example`}>
        <code>{code}</code>
      </pre>
    </figure>
  );
}
