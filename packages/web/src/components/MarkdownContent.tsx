import React, { useCallback, useMemo, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, ExternalLink, FolderOpen, ImageOff, Maximize2, X } from 'lucide-react';
import { api } from '../lib/api';

interface MarkdownContentProps {
  content: string;
  className?: string;
}

interface ParsedLocalRef {
  filePath: string;
  anchor: string;
  fileName: string;
}

interface PreviewMediaItem {
  url: string;
  title: string;
  localPath?: string;
  isVideo?: boolean;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|avif|bmp|ico)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|m4v)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|m4a|aac|ogg|flac)$/i;
const REMARK_PLUGINS = [remarkGfm];

function parseLocalAssetRef(rawUrl?: string): ParsedLocalRef | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (
    /^(?:https?:|mailto:|tel:|data:|blob:|javascript:|vbscript:)/i.test(trimmed) ||
    trimmed.startsWith('/api/') ||
    trimmed.startsWith('/assets/') ||
    trimmed.startsWith('#')
  ) {
    return null;
  }

  let anchor = '';
  let body = trimmed;
  const hashIdx = body.indexOf('#');
  if (hashIdx >= 0) {
    anchor = body.slice(hashIdx);
    body = body.slice(0, hashIdx);
  }

  let filePath = '';
  if (body.startsWith('file://')) {
    try {
      filePath = decodeURIComponent(new URL(body).pathname);
    } catch {
      filePath = decodeURIComponent(body.replace(/^file:\/+/, '/'));
    }
  } else if (
    body.startsWith('/Users/') ||
    body.startsWith('/home/') ||
    body.startsWith('/tmp/') ||
    body.startsWith('/private/') ||
    body.startsWith('/var/folders/') ||
    body.startsWith('/Volumes/') ||
    body.startsWith('~/')
  ) {
    try {
      filePath = /%[0-9A-Fa-f]{2}/.test(body) ? decodeURIComponent(body) : body;
    } catch {
      filePath = body;
    }
  } else {
    return null;
  }

  const segments = filePath.split('/').filter(Boolean);
  const fileName = segments[segments.length - 1] || filePath;
  return { filePath, anchor, fileName };
}

function buildLocalAssetGatewayUrl(filePath: string, thumb = false): string {
  return `/api/local-file?path=${encodeURIComponent(filePath)}${thumb ? '&thumb=1' : ''}`;
}

function safeMarkdownUrlTransform(url: string): string {
  const trimmed = (url || '').trim();
  if (/^(?:javascript|vbscript):/i.test(trimmed)) return '';
  if (/^data:/i.test(trimmed) && !/^data:image\//i.test(trimmed)) return '';
  return trimmed;
}

const CodeBlock = React.memo<{
  language?: string;
  code: string;
}>(({ language, code }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard error
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-code-bg)]">
      <div className="flex items-center justify-between border-b border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-3.5 py-1.5 text-[11px] text-[var(--cw-text-faint)]">
        <span className="font-mono uppercase tracking-wider">{language || 'code'}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-[var(--cw-text-muted)] transition-colors hover:bg-[var(--cw-surface-hover)] hover:text-[var(--cw-text)]"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              <span className="text-emerald-400">已复制</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <pre className="!m-0 overflow-x-auto !border-0 !bg-transparent px-4 py-3 font-mono text-[12px] leading-relaxed text-[var(--cw-text)]">
        <code className="!bg-transparent !p-0">{code}</code>
      </pre>
    </div>
  );
});
CodeBlock.displayName = 'CodeBlock';

const MarkdownImageCard = React.memo<{
  src?: string;
  alt?: string;
  onPreview: (item: PreviewMediaItem) => void;
}>(({ src, alt, onPreview }) => {
  const [failed, setFailed] = useState(false);
  const localRef = useMemo(() => parseLocalAssetRef(src), [src]);
  const checkTarget = localRef ? localRef.filePath : src || '';
  const isRasterThumbCandidate = Boolean(localRef && /\.(?:png|jpe?g)$/i.test(localRef.filePath));
  const inlineUrl = localRef
    ? buildLocalAssetGatewayUrl(localRef.filePath, isRasterThumbCandidate)
    : src || '';
  const fullResUrl = localRef ? buildLocalAssetGatewayUrl(localRef.filePath, false) : src || '';

  if (!inlineUrl) return null;

  if (VIDEO_EXT_RE.test(checkTarget)) {
    return (
      <span className="my-2.5 block overflow-hidden rounded-2xl border border-[var(--cw-border)] bg-black/5 dark:bg-white/5">
        <video
          src={fullResUrl}
          controls
          preload="metadata"
          className="max-h-[420px] w-full object-contain"
        />
      </span>
    );
  }

  if (AUDIO_EXT_RE.test(checkTarget)) {
    return (
      <span className="my-2 block">
        <audio src={fullResUrl} controls preload="metadata" className="w-full max-w-md" />
      </span>
    );
  }

  if (failed) {
    return (
      <span className="my-2 inline-flex flex-wrap items-center gap-2 rounded-xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-3 py-2 text-xs text-[var(--cw-text-muted)]">
        <ImageOff className="h-3.5 w-3.5 shrink-0 text-[var(--cw-text-faint)]" />
        <span className="font-medium">{alt || localRef?.fileName || '本地图片未找到'}</span>
        {localRef && (
          <span className="max-w-[320px] truncate font-mono text-[11px] text-[var(--cw-text-faint)]">
            {localRef.filePath}
          </span>
        )}
      </span>
    );
  }

  return (
    <span className="group relative my-2.5 inline-block max-w-full overflow-hidden rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-card-soft)] transition-colors hover:border-[var(--cw-border-strong)]">
      <img
        src={inlineUrl}
        alt={alt || localRef?.fileName || '预览图片'}
        decoding="async"
        onError={() => setFailed(true)}
        onClick={() =>
          onPreview({
            url: fullResUrl,
            title: alt || localRef?.fileName || '图片预览',
            localPath: localRef?.filePath,
          })
        }
        className="block max-h-[460px] w-auto max-w-full cursor-zoom-in object-contain"
      />
      <span className="pointer-events-none absolute right-2.5 bottom-2.5 inline-flex items-center gap-1 rounded-full bg-black/75 px-2.5 py-1 text-[10.5px] font-medium text-white opacity-0 transition-opacity group-hover:opacity-100">
        <Maximize2 className="h-3 w-3" />
        <span>点击放大原图</span>
      </span>
    </span>
  );
});
MarkdownImageCard.displayName = 'MarkdownImageCard';

const MarkdownContentInner: React.FC<MarkdownContentProps> = ({ content, className = '' }) => {
  const [previewMedia, setPreviewMedia] = useState<PreviewMediaItem | null>(null);

  const handleOpenPreview = useCallback((item: PreviewMediaItem) => {
    setPreviewMedia(item);
  }, []);

  const markdownComponents = useMemo<Components>(
    () => ({
      h1: ({ children }) => (
        <h1 className="mt-5 mb-2.5 text-[18px] font-semibold tracking-tight text-[var(--cw-text)] first:mt-0">
          {children}
        </h1>
      ),
      h2: ({ children }) => (
        <h2 className="mt-4.5 mb-2 text-[15.5px] font-semibold tracking-tight text-[var(--cw-text)] first:mt-0">
          {children}
        </h2>
      ),
      h3: ({ children }) => (
        <h3 className="mt-4 mb-1.5 text-[14px] font-semibold text-[var(--cw-text)] first:mt-0">
          {children}
        </h3>
      ),
      p: ({ children }) => (
        <p className="my-2.5 leading-[1.72] text-[var(--cw-text)] first:mt-0 last:mb-0">
          {children}
        </p>
      ),
      ul: ({ children }) => (
        <ul className="my-2.5 list-disc space-y-1.5 pl-5 marker:text-[var(--cw-text-faint)]">
          {children}
        </ul>
      ),
      ol: ({ children }) => (
        <ol className="my-2.5 list-decimal space-y-1.5 pl-5 marker:text-[var(--cw-text-faint)]">
          {children}
        </ol>
      ),
      li: ({ children }) => <li className="leading-[1.68]">{children}</li>,
      blockquote: ({ children }) => (
        <blockquote className="my-3 rounded-r-xl border-l-[3px] border-sky-400/65 bg-[var(--cw-card-soft)] px-3.5 py-2.5 text-[13px] text-[var(--cw-text-muted)]">
          {children}
        </blockquote>
      ),
      hr: () => <hr className="my-4 border-t border-[var(--cw-border)]" />,
      img: ({ src, alt }) => (
        <MarkdownImageCard src={src} alt={alt} onPreview={handleOpenPreview} />
      ),
      a: ({ href, children }) => {
        const localRef = parseLocalAssetRef(href);
        if (localRef) {
          const isImg = IMAGE_EXT_RE.test(localRef.filePath);
          const isVid = VIDEO_EXT_RE.test(localRef.filePath);
          return (
            <button
              type="button"
              title={localRef.filePath + localRef.anchor}
              onClick={() => {
                if (isImg || isVid) {
                  handleOpenPreview({
                    url: buildLocalAssetGatewayUrl(localRef.filePath, false),
                    title: localRef.fileName,
                    localPath: localRef.filePath,
                    isVideo: isVid,
                  });
                } else {
                  void api.openLocalFile(localRef.filePath, true).catch(() => undefined);
                }
              }}
              className="inline-flex cursor-pointer items-baseline gap-1 font-medium text-sky-500 underline decoration-sky-500/35 underline-offset-2 transition-colors hover:text-sky-400 hover:decoration-sky-400 dark:text-sky-400 dark:hover:text-sky-300"
            >
              <span>{children}</span>
            </button>
          );
        }
        return (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            className="font-medium text-sky-500 underline decoration-sky-500/35 underline-offset-2 transition-colors hover:text-sky-400 hover:decoration-sky-400 dark:text-sky-400 dark:hover:text-sky-300"
          >
            {children}
          </a>
        );
      },
      strong: ({ children }) => (
        <strong className="font-semibold text-[var(--cw-text)]">{children}</strong>
      ),
      table: ({ children }) => (
        <div className="my-3.5 overflow-x-auto rounded-2xl border border-[var(--cw-border)] bg-[var(--cw-surface)]/65">
          <table className="w-full border-collapse text-left text-[12.5px]">{children}</table>
        </div>
      ),
      thead: ({ children }) => (
        <thead className="border-b border-[var(--cw-border)] bg-[var(--cw-card-soft)] text-[11.5px] font-semibold text-[var(--cw-text-muted)]">
          {children}
        </thead>
      ),
      tbody: ({ children }) => (
        <tbody className="divide-y divide-[var(--cw-border)]">{children}</tbody>
      ),
      tr: ({ children }) => (
        <tr className="transition-colors hover:bg-[var(--cw-surface-hover)]/60">{children}</tr>
      ),
      th: ({ children }) => (
        <th className="px-3.5 py-2.5 font-semibold whitespace-nowrap text-[var(--cw-text-muted)]">
          {children}
        </th>
      ),
      td: ({ children }) => (
        <td className="px-3.5 py-2.5 align-top leading-relaxed text-[var(--cw-text)]">
          {children}
        </td>
      ),
      pre: ({ children }) => <>{children}</>,
      code: ({ className: codeClassName, children, ...props }) => {
        const match = /language-([\w-]+)/.exec(codeClassName || '');
        const rawText = String(children ?? '').replace(/\n$/, '');
        const isBlock = Boolean(match) || rawText.includes('\n');
        if (isBlock) {
          return <CodeBlock language={match?.[1]} code={rawText} />;
        }
        return (
          <code
            {...props}
            className="rounded-md border border-[var(--cw-border)] bg-[var(--cw-card-soft)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--cw-inline-code)]"
          >
            {children}
          </code>
        );
      },
    }),
    [handleOpenPreview]
  );

  return (
    <div className={`cw-markdown text-[13.5px] leading-[1.72] text-[var(--cw-text)] ${className}`}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={safeMarkdownUrlTransform}
        components={markdownComponents}
      >
        {content}
      </ReactMarkdown>

      {previewMedia && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 backdrop-blur-sm"
          onClick={() => setPreviewMedia(null)}
        >
          <div
            className="relative flex max-h-[92vh] max-w-[94vw] flex-col items-center gap-3"
            onClick={(e) => e.stopPropagation()}
          >
            {previewMedia.isVideo ? (
              <video
                src={previewMedia.url}
                controls
                autoPlay
                className="max-h-[82vh] max-w-[90vw] rounded-2xl bg-black shadow-2xl"
              />
            ) : (
              <img
                src={previewMedia.url}
                alt={previewMedia.title}
                decoding="async"
                className="max-h-[82vh] max-w-[90vw] rounded-2xl object-contain shadow-2xl"
              />
            )}
            <div className="cw-floating-pill flex flex-wrap items-center gap-3 rounded-full px-4 py-1.5 text-xs">
              <span className="max-w-[320px] truncate font-medium">{previewMedia.title}</span>
              {previewMedia.localPath && (
                <>
                  <button
                    type="button"
                    onClick={() => void api.openLocalFile(previewMedia.localPath!, false)}
                    className="inline-flex items-center gap-1 text-sky-400 hover:underline"
                  >
                    <ExternalLink className="h-3 w-3" />
                    <span>系统预览打开</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void api.openLocalFile(previewMedia.localPath!, true)}
                    className="inline-flex items-center gap-1 text-[var(--cw-text-muted)] hover:text-[var(--cw-text)] hover:underline"
                  >
                    <FolderOpen className="h-3 w-3" />
                    <span>在 Finder 中显示</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setPreviewMedia(null)}
                className="rounded-full p-0.5 hover:bg-[var(--cw-surface-hover)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export const MarkdownContent = React.memo(
  MarkdownContentInner,
  (prev, next) => prev.content === next.content && prev.className === next.className
);
MarkdownContent.displayName = 'MarkdownContent';
