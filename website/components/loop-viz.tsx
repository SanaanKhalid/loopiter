import type { ReactNode } from "react";

const muted = "#8b9088";
const orange = "#ff7a3c";
const red = "#ff5a45";
const green = "#c6ff59";
const ink = "#e6e8e2";
const line = "#d7dbd4";

const grid = Array.from({ length: 28 }, (_, index) => {
  const column = index % 7;
  const row = Math.floor(index / 7);
  return { index, cx: 18 + column * 22, cy: 20 + row * 24 };
});

const failureColors: Record<number, string> = { 3: orange, 9: red, 16: orange, 22: orange, 24: red };

function Frame({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 168 112" aria-hidden="true">
      <rect x="0.5" y="0.5" width="167" height="111" fill="#070807" stroke={line} strokeWidth="1" />
      {children}
    </svg>
  );
}

function Arrow() {
  return (
    <svg viewBox="0 0 36 24" aria-hidden="true">
      <path className="loop-flow" d="M1 12 H26" stroke={line} strokeWidth="1" fill="none" />
      <path d="M22 6 L32 12 L22 18" stroke={line} strokeWidth="1" fill="none" />
    </svg>
  );
}

function DownArrow() {
  return (
    <svg viewBox="0 0 24 36" aria-hidden="true">
      <path className="loop-flow" d="M12 1 V26" stroke={line} strokeWidth="1" fill="none" />
      <path d="M6 22 L12 32 L18 22" stroke={line} strokeWidth="1" fill="none" />
    </svg>
  );
}

function Branch() {
  return (
    <svg viewBox="0 0 48 72" aria-hidden="true">
      <path className="loop-flow" d="M1 36 H16" stroke={line} strokeWidth="1" fill="none" />
      <path className="loop-flow" d="M16 36 C 28 36, 28 16, 40 16" stroke={line} strokeWidth="1" fill="none" />
      <path className="loop-flow" d="M16 36 C 28 36, 28 56, 40 56" stroke={line} strokeWidth="1" fill="none" />
      <path d="M36 11 L46 16 L36 21" stroke={line} strokeWidth="1" fill="none" />
      <path d="M36 51 L46 56 L36 61" stroke={line} strokeWidth="1" fill="none" />
    </svg>
  );
}

function Merge() {
  return (
    <svg viewBox="0 0 48 72" aria-hidden="true">
      <path className="loop-flow" d="M2 16 C 16 16, 18 36, 32 36" stroke={line} strokeWidth="1" fill="none" />
      <path className="loop-flow" d="M2 56 C 16 56, 18 36, 32 36" stroke={line} strokeWidth="1" fill="none" />
      <path className="loop-flow" d="M32 36 H40" stroke={line} strokeWidth="1" fill="none" />
      <path d="M36 30 L46 36 L36 42" stroke={line} strokeWidth="1" fill="none" />
    </svg>
  );
}

function WideConnector({ kind }: { kind: "arrow" | "branch" | "merge" }) {
  if (kind === "branch") return <Branch />;
  if (kind === "merge") return <Merge />;
  return <Arrow />;
}

function Connector({ kind }: { kind: "arrow" | "branch" | "merge" }) {
  return (
    <div className={`loop-connector loop-connector-${kind}`}>
      <span className="loop-connector-wide">
        <WideConnector kind={kind} />
      </span>
      <span className="loop-connector-down">
        <DownArrow />
      </span>
    </div>
  );
}

function Panel({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="loop-panel">
      <Frame>{children}</Frame>
      <span>{label}</span>
    </div>
  );
}

export function LoopViz() {
  return (
    // The diagram is inline SVG, so the text alternative lives on the figure.
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
    <figure className="loop-viz" role="img" aria-labelledby="loop-viz-title" aria-describedby="loop-viz-desc">
      <p id="loop-viz-title" className="sr-only">From production runs to a served change</p>
      <p id="loop-viz-desc" className="sr-only">
        Many runs appear as muted dots. A few failures are highlighted. Those failures cluster into lessons. One improved candidate is proposed. A gate compares the current version with the candidate. The accepted candidate is served.
      </p>
      <div className="loop-viz-flow">
        <Panel label="Runs">
          {grid.map((dot) => (
            <circle key={dot.index} cx={dot.cx} cy={dot.cy} r="2.4" fill={muted} />
          ))}
        </Panel>
        <Connector kind="arrow" />
        <Panel label="Failures">
          {grid.map((dot) => {
            const fill = failureColors[dot.index] ?? muted;
            return (
              <circle
                key={dot.index}
                className={failureColors[dot.index] ? "loop-hot" : undefined}
                cx={dot.cx}
                cy={dot.cy}
                r={failureColors[dot.index] ? "3" : "2.4"}
                fill={fill}
              />
            );
          })}
        </Panel>
        <Connector kind="branch" />
        <Panel label="Lessons">
          <rect x="34" y="16" width="100" height="80" rx="18" fill="none" stroke={orange} strokeWidth="1" strokeDasharray="3 3" />
          <path d="M58 38 H86 L112 52 L90 74 H62 L78 54 Z" stroke={orange} strokeWidth="1" fill="none" />
          {[
            [58, 38],
            [86, 34],
            [112, 52],
            [90, 74],
            [62, 70],
            [78, 54],
          ].map(([cx, cy]) => (
            <circle key={`${cx}-${cy}`} className="loop-hot" cx={cx} cy={cy} r="3.2" fill={orange} />
          ))}
        </Panel>
        <Connector kind="merge" />
        <Panel label="Candidate">
          <rect x="48" y="46" width="64" height="36" rx="8" fill="none" stroke={muted} strokeWidth="1" />
          <rect x="56" y="32" width="64" height="36" rx="8" fill="#070807" stroke={orange} strokeWidth="1.25" />
          <text x="88" y="54" textAnchor="middle" fill={ink} fontSize="11" fontFamily="Arial, sans-serif">
            prompt
          </text>
        </Panel>
        <Connector kind="arrow" />
        <Panel label="Gate">
          <path d="M14 90 C 38 90, 46 34, 78 34 C 110 34, 116 90, 146 90" stroke={orange} strokeWidth="1.5" fill="rgba(255,122,60,0.08)" />
          <path d="M22 90 C 50 90, 62 18, 96 18 C 130 18, 138 90, 154 90" stroke={green} strokeWidth="1.5" fill="rgba(198,255,89,0.08)" />
          <path d="M14 90 H154" stroke={line} strokeWidth="1" opacity="0.55" />
        </Panel>
        <Connector kind="arrow" />
        <Panel label="Served">
          <rect x="42" y="28" width="84" height="56" rx="12" fill="none" stroke={green} strokeWidth="1" opacity="0.45" />
          <rect x="50" y="36" width="68" height="40" rx="8" fill="#070807" stroke={green} strokeWidth="1.25" />
          <text x="84" y="60" textAnchor="middle" fill={ink} fontSize="11" fontFamily="Arial, sans-serif">
            live
          </text>
        </Panel>
      </div>
    </figure>
  );
}
