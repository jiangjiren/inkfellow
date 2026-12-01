import { parseNoteMarkdown, substituteLatexMath } from "./noteMarkdown";
import { splitObsidianTarget } from "./obsidianTargets";

export interface TocEntry {
  level: number;
  text: string;
  slug: string;
}

export const slugifyHeading = (value: string) =>
  value
    .trim()
    .toLocaleLowerCase()
    .replace(/[^\p{Letter}\p{Number}\s-]/gu, "")
    .replace(/\s+/g, "-");

type HeadingNode = {
  type: string;
  tagName?: string;
  value?: string;
  alt?: string | null;
  properties?: Record<string, unknown>;
  children?: HeadingNode[];
};

export function markdownHeadingText(node: HeadingNode | undefined, fromMarkdownSource = false): string {
  if (!node) return "";
  if (node.type === "text" && fromMarkdownSource) {
    return substituteLatexMath(node.value ?? "").replace(/!?\[\[([^\]]+)\]\]/g, (_match, rawTarget: string) => {
      const { alias, heading, blockId, target } = splitObsidianTarget(rawTarget);
      return alias || heading || blockId || target;
    });
  }
  if (node.type === "break" || node.tagName === "br") return " ";
  const href = node.properties?.href;
  if (typeof href === "string" && href.startsWith("inkfellow-block:")) return "";
  if (node.tagName === "sup" && node.children?.some((child) => child.properties?.dataFootnoteRef != null)) return "";
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (node.tagName === "img") return typeof node.properties?.alt === "string" ? node.properties.alt : "";
  return node.value ?? node.children?.map((child) => markdownHeadingText(child, fromMarkdownSource)).join("") ?? "";
}

const trailingBlockId = /[ \t]+\^[A-Za-z0-9-]+[ \t]*$/;

export function extractHeadings(markdown: string): TocEntry[] {
  const firstNewline = markdown.indexOf("\n");
  const frontMatterEnd = markdown.startsWith("---") && firstNewline >= 0
    ? /^---[ \t]*\r?$/m.exec(markdown.slice(firstNewline + 1))
    : null;
  const body = frontMatterEnd
    ? markdown.slice(firstNewline + 1 + frontMatterEnd.index + frontMatterEnd[0].length)
    : markdown;
  const all: TocEntry[] = [];
  const seenSlugs = new Set<string>();

  for (const node of parseNoteMarkdown(body).children) {
    if (node.type !== "heading") continue;
    const headingSource = body.slice(node.position?.start.offset, node.position?.end.offset);
    const headingText = markdownHeadingText(node, true);
    const label = trailingBlockId.test(headingSource) ? headingText.replace(trailingBlockId, "") : headingText;
    const text = label.replace(/\s+/g, " ").trim();
    const slug = slugifyHeading(text);
    if (!slug || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    all.push({ level: node.depth, text, slug });
  }

  if (all.length === 0) return [];

  const minLevel = Math.min(...all.map((h) => h.level));
  const minCount = all.filter((h) => h.level === minLevel).length;
  const deeperLevels = all.filter((h) => h.level > minLevel).map((h) => h.level);
  const topLevel = minCount > 1 || deeperLevels.length === 0 ? minLevel : Math.min(...deeperLevels);

  // 找到第二层（topLevel 之下最浅的一层）
  const secondaryLevels = all.filter((h) => h.level > topLevel).map((h) => h.level);
  const secondLevel = secondaryLevels.length > 0 ? Math.min(...secondaryLevels) : null;

  return all.filter((h) => h.level === topLevel || (secondLevel !== null && h.level === secondLevel));
}
