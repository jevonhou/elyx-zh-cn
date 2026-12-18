import { parse, type ParseResult } from '@babel/parser';
import type * as t from '@babel/types';
import { parse as parseHtml } from 'parse5';

export function parseSourceAst(code: string, isTypeScript: boolean): ParseResult<t.File> {
  return parse(code, {
    sourceType: 'unambiguous',
    errorRecovery: false,
    plugins: isTypeScript
      ? ['typescript', 'decorators-legacy', 'importAttributes']
      : ['jsx', 'importAttributes'],
  });
}

export interface HtmlEntryInfo {
  readonly titleSpan?: {
    readonly start: number;
    readonly end: number;
    readonly text: string;
  };
  readonly scriptPaths: readonly string[];
  readonly preloadPaths: readonly string[];
}

interface Parse5Node {
  nodeName: string;
  attrs?: { name: string; value: string }[];
  childNodes?: Parse5Node[];
  value?: string;
  sourceCodeLocation?: {
    startOffset: number;
    endOffset: number;
  };
}

export function inspectHtmlEntry(html: string): HtmlEntryInfo {
  const doc = parseHtml(html, { sourceCodeLocationInfo: true }) as unknown as Parse5Node;
  let titleSpan: HtmlEntryInfo['titleSpan'];
  const scriptPaths: string[] = [];
  const preloadPaths: string[] = [];

  function walk(node: Parse5Node, parentName: string): void {
    if (
      node.nodeName === 'title' &&
      parentName === 'head' &&
      !titleSpan &&
      node.childNodes?.length === 1
    ) {
      const child = node.childNodes[0]!;
      if (child.nodeName === '#text' && child.value && child.sourceCodeLocation) {
        titleSpan = {
          start: child.sourceCodeLocation.startOffset,
          end: child.sourceCodeLocation.endOffset,
          text: child.value,
        };
      }
    } else if (node.nodeName === 'script' && node.attrs) {
      const src = node.attrs.find((a) => a.name === 'src')?.value;
      if (src) scriptPaths.push(src);
    } else if (node.nodeName === 'link' && node.attrs) {
      const rel = node.attrs.find((a) => a.name === 'rel')?.value;
      const href = node.attrs.find((a) => a.name === 'href')?.value;
      if (rel === 'modulepreload' && href) preloadPaths.push(href);
    }
    if (node.childNodes) {
      for (const child of node.childNodes) walk(child, node.nodeName);
    }
  }

  walk(doc, '');
  return titleSpan ? { titleSpan, scriptPaths, preloadPaths } : { scriptPaths, preloadPaths };
}
