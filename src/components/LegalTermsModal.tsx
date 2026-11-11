import React, { useEffect, useState } from 'react';
import { Check, Copy, FileText, Lock, Scale, X } from 'lucide-react';
import { useConfigInvalidation } from '../context/RealtimeSyncContext';

export type LegalTab = 'terms' | 'privacy';

interface LegalTermsModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: LegalTab;
  initialSectionId?: string;
}

interface PolicyNoticeCardProps {
  id: string;
  title: string;
  content?: string;
  accent: 'red' | 'emerald' | 'blue';
}

const ALLOWED_POLICY_TAGS = new Set([
  'a', 'article', 'b', 'blockquote', 'br', 'code', 'del', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hr', 'i', 'li', 'ol', 'p', 'pre', 's', 'section', 'span', 'strong', 'table', 'tbody', 'td', 'th', 'thead',
  'tr', 'u', 'ul',
]);
const BLOCKED_POLICY_TAGS = new Set(['base', 'button', 'embed', 'form', 'iframe', 'input', 'link', 'meta', 'object', 'script', 'style', 'svg']);
const ALLOWED_POLICY_ATTRIBUTES = new Set(['colspan', 'href', 'rel', 'rowspan', 'start', 'target', 'title']);

const hasNotice = (content?: string): content is string => typeof content === 'string' && content.trim().length > 0;
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
})[character] ?? character);

const isSafeHref = (value: string) => /^(https?:|mailto:|tel:|\/|\.\/|\.\.\/|#)/i.test(value.trim());

const sanitizeHtml = (html: string) => {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const elements = Array.from(parsed.body.querySelectorAll('*')).reverse();

  elements.forEach((element) => {
    const tagName = element.tagName.toLowerCase();

    if (BLOCKED_POLICY_TAGS.has(tagName)) {
      element.remove();
      return;
    }

    if (!ALLOWED_POLICY_TAGS.has(tagName)) {
      element.replaceWith(...Array.from(element.childNodes));
      return;
    }

    Array.from(element.attributes).forEach((attribute) => {
      const name = attribute.name.toLowerCase();
      if (!ALLOWED_POLICY_ATTRIBUTES.has(name) || (name === 'href' && !isSafeHref(attribute.value))) {
        element.removeAttribute(attribute.name);
      }
    });

    if (tagName === 'a' && element.getAttribute('target') === '_blank') {
      element.setAttribute('rel', 'noopener noreferrer');
    }
  });

  return parsed.body.innerHTML.trim();
};

const renderInlineMarkdown = (value: string) => {
  const escaped = escapeHtml(value);
  return escaped
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:|tel:)[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, '<strong>$1$2</strong>')
    .replace(/\*([^*]+)\*|_([^_]+)_/g, '<em>$1$2</em>');
};

const renderMarkdown = (markdown: string) => {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: string[] = [];
  let paragraph: string[] = [];
  let list: { type: 'ol' | 'ul'; items: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push(`<p>${paragraph.map(renderInlineMarkdown).join('<br />')}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      blocks.push(`<${list.type}>${list.items.map((item) => `<li>${renderInlineMarkdown(item)}</li>`).join('')}</${list.type}>`);
      list = null;
    }
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const unorderedItem = /^[-*+]\s+(.+)$/.exec(line);
    const orderedItem = /^\d+\.\s+(.+)$/.exec(line);

    if (/^```/.test(line)) {
      flushParagraph();
      flushList();
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !/^```/.test(lines[index])) {
        codeLines.push(lines[index]);
        index += 1;
      }
      blocks.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
    } else if (!line.trim()) {
      flushParagraph();
      flushList();
    } else if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      blocks.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
    } else if (/^([-*_])\1\1+\s*$/.test(line)) {
      flushParagraph();
      flushList();
      blocks.push('<hr />');
    } else if (unorderedItem || orderedItem) {
      flushParagraph();
      const type = unorderedItem ? 'ul' : 'ol';
      if (list && list.type !== type) flushList();
      list ??= { type, items: [] };
      list.items.push((unorderedItem ?? orderedItem)![1]);
    } else if (line.startsWith('>')) {
      flushParagraph();
      flushList();
      blocks.push(`<blockquote>${renderInlineMarkdown(line.replace(/^>\s?/, ''))}</blockquote>`);
    } else {
      flushList();
      paragraph.push(line);
    }
  }

  flushParagraph();
  flushList();
  return sanitizeHtml(blocks.join(''));
};

const toPolicyHtml = (content?: string) => {
  if (!hasNotice(content)) return null;
  const trimmedContent = content.trim();
  return /<\/?[a-z][\s\S]*>/i.test(trimmedContent)
    ? sanitizeHtml(trimmedContent)
    : renderMarkdown(trimmedContent);
};

const PolicyNoticeCard: React.FC<PolicyNoticeCardProps> = ({ id, title, content, accent }) => {
  const policyHtml = toPolicyHtml(content);
  const accentClasses = {
    red: 'border-red-900/40 text-red-400',
    emerald: 'border-emerald-900/40 text-emerald-400',
    blue: 'border-blue-900/40 text-blue-400',
  }[accent];

  return (
    <section id={id} className={`p-5 sm:p-6 rounded-3xl bg-slate-950/80 border space-y-4 ${accentClasses}`}>
      <h3 className="text-base font-bold text-white">{title}</h3>
      {policyHtml ? (
        <article
          className="text-sm text-slate-200 whitespace-normal [&_a]:text-red-400 [&_a]:underline [&_a]:hover:text-red-300 [&_blockquote]:border-l-2 [&_blockquote]:border-slate-600 [&_blockquote]:pl-4 [&_blockquote]:italic [&_code]:rounded [&_code]:bg-slate-800 [&_code]:px-1.5 [&_code]:py-0.5 [&_h1]:mb-4 [&_h1]:text-2xl [&_h1]:font-bold [&_h1]:text-white [&_h2]:mb-3 [&_h2]:text-xl [&_h2]:font-bold [&_h2]:text-white [&_h3]:mb-2 [&_h3]:text-lg [&_h3]:font-bold [&_h3]:text-white [&_li]:ml-5 [&_li]:list-disc [&_ol]:space-y-2 [&_ol]:pl-5 [&_ol_li]:list-decimal [&_p]:mb-3 [&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:bg-slate-900 [&_pre]:p-4 [&_pre]:text-xs [&_table]:w-full [&_table]:border-collapse [&_td]:border [&_td]:border-slate-700 [&_td]:p-2 [&_th]:border [&_th]:border-slate-700 [&_th]:bg-slate-900 [&_th]:p-2 [&_ul]:space-y-2 [&_ul]:pl-5"
          dangerouslySetInnerHTML={{ __html: policyHtml }}
        />
      ) : (
        <p className="text-sm text-slate-500">No notice available at this time.</p>
      )}
    </section>
  );
};

export const LegalTermsModal: React.FC<LegalTermsModalProps> = ({
  isOpen,
  onClose,
  initialTab = 'terms',
  initialSectionId,
}) => {
  const [activeTab, setActiveTab] = useState<LegalTab>(initialTab);
  const [copied, setCopied] = useState(false);
  const { platformSettings } = useConfigInvalidation(isOpen, 'content');

  useEffect(() => {
    if (isOpen) setActiveTab(initialTab);
  }, [isOpen, initialTab]);

  useEffect(() => {
    if (!isOpen || !initialSectionId) return;
    const target = document.getElementById(initialSectionId);
    if (target) {
      setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
    }
  }, [isOpen, initialSectionId, activeTab]);

  if (!isOpen) return null;

  const handleCopyLink = () => {
    navigator.clipboard.writeText(`${window.location.origin}#legal-terms`);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/85 backdrop-blur-md animate-in fade-in duration-200">
      <div className="relative w-full max-w-4xl max-h-[90vh] bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl flex flex-col overflow-hidden text-slate-100">
        <div className="p-5 sm:p-6 border-b border-slate-800/80 bg-slate-950/60 flex items-center justify-between gap-4">
          <div className="flex items-center space-x-3.5">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-red-600/30 to-rose-600/10 border border-red-500/30 flex items-center justify-center text-red-400 shrink-0 shadow-inner">
              <Scale className="w-6 h-6" />
            </div>
            <h2 className="text-lg sm:text-xl font-extrabold text-white tracking-tight">Legal &amp; Compliance Center</h2>
          </div>
          <div className="flex items-center space-x-2">
            <button
              onClick={handleCopyLink}
              className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] hover:shadow-md cursor-pointer"
              title="Copy link to legal notices"
            >
              {copied ? <><Check className="w-3.5 h-3.5 text-emerald-400" /><span className="text-emerald-400">Copied</span></> : <><Copy className="w-3.5 h-3.5 text-slate-400" /><span>Copy Link</span></>}
            </button>
            <button
              onClick={onClose}
              className="p-2 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-white transition-all duration-300 ease-in-out hover:scale-105 active:scale-95 cursor-pointer"
              title="Close legal notices"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="px-5 sm:px-6 py-3 border-b border-slate-800 bg-slate-900/90">
          <div className="flex items-center space-x-2 bg-slate-950 p-1 rounded-2xl border border-slate-800 w-fit">
            <button
              onClick={() => setActiveTab('terms')}
              className={`flex items-center space-x-2 px-4 py-2 rounded-xl text-xs font-bold transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] cursor-pointer ${activeTab === 'terms' ? 'bg-red-600 text-white shadow-md shadow-red-950/60 hover:shadow-red-500/20' : 'text-slate-400 hover:text-slate-200'}`}
            >
              <FileText className="w-4 h-4" />
              <span>Terms &amp; AUP</span>
            </button>
            <button
              onClick={() => setActiveTab('privacy')}
              className={`flex items-center space-x-2 px-4 py-2 rounded-xl text-xs font-bold transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] cursor-pointer ${activeTab === 'privacy' ? 'bg-red-600 text-white shadow-md shadow-red-950/60 hover:shadow-red-500/20' : 'text-slate-400 hover:text-slate-200'}`}
            >
              <Lock className="w-4 h-4" />
              <span>Privacy</span>
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 sm:p-8 space-y-5">
          {activeTab === 'terms' ? (
            <>
              <PolicyNoticeCard id="terms" title="Terms Notice" content={platformSettings.terms_notice} accent="red" />
              <PolicyNoticeCard id="aup" title="Acceptable Use Notice" content={platformSettings.aup_notice} accent="red" />
              <PolicyNoticeCard id="tutorials" title="Tutorials" content={platformSettings.tutorials_content} accent="blue" />
            </>
          ) : (
            <PolicyNoticeCard id="privacy" title="Privacy Notice" content={platformSettings.privacy_notice} accent="emerald" />
          )}
        </div>
      </div>
    </div>
  );
};
