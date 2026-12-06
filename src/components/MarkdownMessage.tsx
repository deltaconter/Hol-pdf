import { Fragment, type ReactElement } from 'react';
import { parseMarkdown, type Block, type Inline } from '../utils/miniMarkdown';

function renderInlines(inlines: Inline[], keyPrefix = 'i'): ReactElement[] {
  return inlines.map((n, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (n.t) {
      case 'text':
        return <Fragment key={key}>{n.v}</Fragment>;
      case 'bold':
        return (
          <strong key={key} className="font-semibold text-white">
            {renderInlines(n.c, key)}
          </strong>
        );
      case 'italic':
        return (
          <em key={key} className="italic">
            {renderInlines(n.c, key)}
          </em>
        );
      case 'code':
        return (
          <code key={key} className="font-mono text-[11px] px-1 py-0.5 rounded bg-slate-800/80 text-purple-200">
            {n.v}
          </code>
        );
      case 'cite':
        return (
          <span
            key={key}
            className="inline-flex items-center px-1.5 mx-0.5 rounded bg-purple-950/70 border border-purple-800/50 text-[10px] font-mono text-purple-300 align-baseline"
          >
            p. {n.page}
          </span>
        );
    }
  });
}

function renderBlock(b: Block, i: number): ReactElement {
  const key = `b-${i}`;
  switch (b.type) {
    case 'heading': {
      const cls =
        b.level === 1
          ? 'text-sm font-bold text-slate-100 pt-1'
          : b.level === 2
          ? 'text-[13px] font-semibold text-slate-100 pt-1'
          : 'text-xs font-semibold text-purple-200 pt-0.5';
      return (
        <div key={key} className={cls}>
          {renderInlines(b.inlines, key)}
        </div>
      );
    }
    case 'paragraph':
      return (
        <p key={key} className="whitespace-pre-line">
          {renderInlines(b.inlines, key)}
        </p>
      );
    case 'list':
      return (
        <div key={key} className="space-y-1">
          {b.items.map((it, j) => (
            <div key={`${key}-${j}`} className="flex gap-2" style={{ marginLeft: it.level * 14 }}>
              <span className="text-purple-300 shrink-0 min-w-[1rem] text-right">{it.marker}</span>
              <span className="min-w-0 flex-1">{renderInlines(it.inlines, `${key}-${j}`)}</span>
            </div>
          ))}
        </div>
      );
    case 'quote':
      return (
        <blockquote key={key} className="border-l-2 border-purple-500/60 pl-3 italic text-slate-300 whitespace-pre-line">
          {renderInlines(b.inlines, key)}
        </blockquote>
      );
    case 'code':
      return (
        <pre key={key} className="bg-slate-900/80 rounded-lg p-2 text-[11px] font-mono overflow-x-auto whitespace-pre-wrap">
          {b.text}
        </pre>
      );
    case 'hr':
      return <hr key={key} className="border-slate-700/70" />;
  }
}

export function MarkdownMessage({ text }: { text: string }) {
  const blocks = parseMarkdown(text);
  return <div className="space-y-2 text-xs font-sans leading-relaxed">{blocks.map(renderBlock)}</div>;
}
