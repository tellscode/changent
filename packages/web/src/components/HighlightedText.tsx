import { parseTemplate } from '@changent/shared';

export function HighlightedText(props: { text: string; className?: string; emptyLabel?: string }) {
  if (props.text.length === 0) {
    return <div className={`highlighted ${props.className ?? ''} muted`}>{props.emptyLabel ?? 'Nothing to preview'}</div>;
  }
  const parsed = parseTemplate(props.text);
  return (
    <div className={`highlighted ${props.className ?? ''}`}>
      {parsed.segments.map((segment, index) => {
        if (segment.kind === 'secret') {
          return (
            <mark key={index} className="placeholder-token" title="Credential placeholder">
              {`{{secret:${segment.name}}}`}
            </mark>
          );
        }
        if (segment.kind === 'escaped') {
          return (
            <span key={index} className="placeholder-escaped" title="Escaped placeholder literal">
              {`{{secret:${segment.name}}}`}
            </span>
          );
        }
        return <span key={index}>{segment.value}</span>;
      })}
      {parsed.problems.length > 0 ? (
        <div className="field-error">
          {parsed.problems.map((problem, index) => (
            <div key={index}>{problem.message}</div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
