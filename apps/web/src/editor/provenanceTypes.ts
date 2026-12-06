export interface ProvenanceInfo {
  source?: string;
  tool?: string;
  rationale?: string;
}

export interface AuthorGutterRun {
  key: string;
  author: string;
  pending: boolean;
  provenance: ProvenanceInfo | null;
  blockIds: string[];
  top: number;
  height: number;
}
