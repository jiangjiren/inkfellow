import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm);

export const parseNoteMarkdown = (markdown: string) => parser.parse(markdown);

const LATEX_SYMBOLS: Record<string, string> = {
  rightarrow: "→", Rightarrow: "⇒", leftarrow: "←", Leftarrow: "⇐",
  leftrightarrow: "↔", Leftrightarrow: "⇔", uparrow: "↑", downarrow: "↓",
  to: "→", gets: "←", implies: "⟹", iff: "⟺",
  times: "×", div: "÷", pm: "±", cdot: "·", ldots: "…", cdots: "⋯",
  infty: "∞", partial: "∂", nabla: "∇", sqrt: "√",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε",
  theta: "θ", lambda: "λ", mu: "μ", pi: "π", sigma: "σ", tau: "τ",
  phi: "φ", omega: "ω", Delta: "Δ", Sigma: "Σ", Omega: "Ω",
  leq: "≤", geq: "≥", neq: "≠", approx: "≈", equiv: "≡",
  in: "∈", notin: "∉", subset: "⊂", cup: "∪", cap: "∩",
  forall: "∀", exists: "∃",
};

export const substituteLatexMath = (text: string) =>
  text.replace(/\$([^$\r\n]+?)\$(?!\d)/g, (match, inner: string) => {
    const trimmed = inner.trim();
    const replaced = trimmed.replace(/\\([A-Za-z]+)/g, (_, cmd: string) => LATEX_SYMBOLS[cmd] ?? `\\${cmd}`);
    return replaced.includes("\\") ? match : replaced;
  });
