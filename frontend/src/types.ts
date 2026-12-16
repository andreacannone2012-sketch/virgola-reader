export type Book = {
  id: string;
  title: string;
  original_name: string;
  size_bytes: number;
  sha256: string;
  added_at: string;
};

export type AnnotationKind = "ink" | "highlight" | "text" | "image";

export type NormalizedPoint = {
  x: number;
  y: number;
  pressure?: number;
};

export type Annotation = {
  id: string;
  book_id: string;
  page_index: number;
  kind: AnnotationKind;
  payload: {
    points?: NormalizedPoint[];
    text?: string;
    x?: number;
    y?: number;
    [key: string]: unknown;
  };
  style: {
    color?: string;
    width?: number;
    opacity?: number;
    [key: string]: unknown;
  };
  created_at: string;
  updated_at: string;
  origin_device_id: string;
  revision: number;
  deleted_at: string | null;
  deletion_scope: "device_only" | "all_devices";
  user_confirmed: boolean;
};

export type ReaderTool = "hand" | "link" | "pen" | "highlighter" | "text" | "eraser";
