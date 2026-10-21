export type NodeKind = 'file' | 'class' | 'interface' | 'function' | 'method' | 'nest_module';

export type EdgeKind =
  | 'imports'
  | 'calls'
  | 'renders'
  | 'extends'
  | 'implements'
  | 'contains'
  | 'provides'
  | 'imports_module'
  | 'exports'
  | 'injects'
  | 'decorated-by';

export type Confidence = 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS';

export interface NodeInsert {
  kind: NodeKind;
  name: string;
  qualified_name: string;
  file_path: string;
  line_start?: number;
  line_end?: number;
  parent_qualified?: string;
  extra?: Record<string, unknown>;
  file_hash?: string;
  confidence?: Confidence;
}

export interface EdgeInsert {
  kind: EdgeKind;
  source_qualified: string;
  target_qualified: string;
  file_path: string;
  line?: number;
  confidence?: Confidence;
  extra?: Record<string, unknown>;
}

export interface NodeRow {
  id: number;
  kind: NodeKind;
  name: string;
  qualified_name: string;
  file_path: string;
  line_start: number | null;
  line_end: number | null;
  parent_qualified: string | null;
  extra: string;
  file_hash: string | null;
  confidence: Confidence;
  centrality_score: number;
  updated_at: number;
}

export interface EdgeRow {
  id: number;
  kind: EdgeKind;
  source_qualified: string;
  target_qualified: string;
  file_path: string;
  line: number;
  confidence: Confidence;
  extra: string;
  updated_at: number;
}
