export interface AXNode {
  nodeId: string;
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
  sessionId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[];
}

export interface SnapshotRef {
  ref: string;
  backendDOMNodeId: number;
  sessionId?: string;
  role: string;
  name: string;
}

export interface SnapshotDiff {
  changed: boolean;
  text: string;
  added: number;
  removed: number;
}

export interface SnapshotBudget {
  interactive?: boolean;
  maxNodes?: number;
  maxChars?: number;
}

export function formatAriaTree(nodes: readonly AXNode[], options?: SnapshotBudget): {
  text: string;
  lines: string[];
  refs: Map<string, SnapshotRef>;
  truncated: boolean;
  totalNodes: number;
};
export function diffSnapshots(previousLines: readonly string[], currentLines: readonly string[]): SnapshotDiff;
export function parseRef(target: string): string | null;
