import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
import type { Annotation, AnnotationKind, NormalizedPoint, ReaderTool } from "../types";

type Props = {
  document: PDFDocumentProxy;
  bookId: string;
  pageIndex: number;
  zoom: number;
  annotations: Annotation[];
  tool: ReaderTool;
  inkColor: string;
  searchTerm: string;
  onRequestText: (pageIndex: number, point: NormalizedPoint) => void;
  onExternalLink: (url: string) => void;
  onCreate: (annotation: Omit<Annotation, "created_at" | "updated_at" | "origin_device_id" | "revision" | "deleted_at" | "deletion_scope" | "user_confirmed">) => void;
  onDelete: (annotationId: string) => void;
  onNavigate: (pageIndex: number) => void;
};

type PdfLink = {
  rect: number[];
  url?: string | null;
  dest?: string | unknown[] | null;
  title?: string;
  subtype?: string;
};

type PageSize = { width: number; height: number };
type DraftStroke = { kind: AnnotationKind; points: NormalizedPoint[] };

const MAX_RENDER_SIDE = 4096;
const MAX_CANVAS_PIXELS = 18_000_000;
const CACHE_BUDGET_BYTES = 96 * 1024 * 1024;
const pageCanvasCache = new Map<string, HTMLCanvasElement>();
let pageCanvasCacheBytes = 0;

function cachePut(key: string, value: HTMLCanvasElement) {
  const bytes = value.width * value.height * 4;
  const previous = pageCanvasCache.get(key);
  if (previous) {
    pageCanvasCacheBytes -= previous.width * previous.height * 4;
    pageCanvasCache.delete(key);
  }
  if (bytes > CACHE_BUDGET_BYTES) return;
  pageCanvasCache.set(key, value);
  pageCanvasCacheBytes += bytes;
  while (pageCanvasCacheBytes > CACHE_BUDGET_BYTES) {
    const oldestKey = pageCanvasCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = pageCanvasCache.get(oldestKey);
    if (oldest) pageCanvasCacheBytes -= oldest.width * oldest.height * 4;
    pageCanvasCache.delete(oldestKey);
  }
}

function cacheGet(key: string) {
  const value = pageCanvasCache.get(key);
  if (!value) return undefined;
  pageCanvasCache.delete(key);
  pageCanvasCache.set(key, value);
  return value;
}

function drawPath(
  context: CanvasRenderingContext2D,
  points: NormalizedPoint[],
  width: number,
  height: number,
) {
  if (!points.length) return;
  const first = points[0];
  const startX = first.x * width;
  const startY = first.y * height;
  context.beginPath();
  context.moveTo(startX, startY);

  if (points.length === 1) {
    context.arc(startX, startY, Math.max(0.7, context.lineWidth / 2), 0, Math.PI * 2);
    context.fillStyle = context.strokeStyle;
    context.fill();
    return;
  } else if (points.length === 2) {
    context.lineTo(points[1].x * width, points[1].y * height);
  } else {
    // Smooth the raw pointer samples into a continuous quadratic path.
    for (let index = 1; index < points.length - 1; index += 1) {
      const current = points[index];
      const next = points[index + 1];
      const middleX = (current.x + next.x) * width / 2;
      const middleY = (current.y + next.y) * height / 2;
      context.quadraticCurveTo(current.x * width, current.y * height, middleX, middleY);
    }
    const last = points[points.length - 1];
    context.lineTo(last.x * width, last.y * height);
  }
  context.stroke();
}

function distanceToSegmentPixels(
  point: NormalizedPoint,
  start: NormalizedPoint,
  end: NormalizedPoint,
  size: PageSize,
) {
  const px = point.x * size.width;
  const py = point.y * size.height;
  const ax = start.x * size.width;
  const ay = start.y * size.height;
  const bx = end.x * size.width;
  const by = end.y * size.height;
  const dx = bx - ax;
  const dy = by - ay;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function annotationTouchesPoint(annotation: Annotation, point: NormalizedPoint, size: PageSize) {
  const x = Number(annotation.payload.x ?? 0) * size.width;
  const y = Number(annotation.payload.y ?? 0) * size.height;
  if (annotation.kind === "text") {
    return Math.hypot(x - point.x * size.width, y - point.y * size.height) < 26;
  }
  const raw = annotation.payload.points;
  if (!Array.isArray(raw) || raw.length === 0) return false;
  const points = raw as NormalizedPoint[];
  const lineWidth = Number(annotation.style.width ?? 3) * size.width / 700;
  const radius = Math.max(13, lineWidth / 2 + 9);
  if (points.length === 1) {
    return Math.hypot((points[0].x - point.x) * size.width, (points[0].y - point.y) * size.height) < radius;
  }
  for (let index = 1; index < points.length; index += 1) {
    if (distanceToSegmentPixels(point, points[index - 1], points[index], size) < radius) return true;
  }
  return false;
}

export default function PdfPage({
  document,
  bookId,
  pageIndex,
  zoom,
  annotations,
  tool,
  inkColor,
  searchTerm,
  onRequestText,
  onExternalLink,
  onCreate,
  onDelete,
  onNavigate,
}: Props) {
  const pageCanvasRef = useRef<HTMLCanvasElement>(null);
  const searchCanvasRef = useRef<HTMLCanvasElement>(null);
  const annotationCanvasRef = useRef<HTMLCanvasElement>(null);
  const erasedIdsRef = useRef<Set<string>>(new Set());
  const draftRef = useRef<DraftStroke | null>(null);
  const [page, setPage] = useState<PDFPageProxy | null>(null);
  const [pageSize, setPageSize] = useState<PageSize | null>(null);
  const [rasterRevision, setRasterRevision] = useState(0);
  const [pdfLinks, setPdfLinks] = useState<PdfLink[]>([]);

  useEffect(() => {
    let cancelled = false;
    setPage(null);
    setPageSize(null);
    document.getPage(pageIndex + 1).then((loadedPage) => {
      if (!cancelled) setPage(loadedPage);
    }).catch((error: unknown) => {
      console.error("Impossibile aprire la pagina PDF", error);
    });
    return () => {
      cancelled = true;
    };
  }, [document, pageIndex]);

  useEffect(() => {
    if (!page) return;
    let cancelled = false;
    page.getAnnotations({ intent: "display" }).then((items) => {
      if (!cancelled) {
        setPdfLinks(items.filter((item) => item.subtype === "Link") as PdfLink[]);
      }
    }).catch((error: unknown) => {
      if (!cancelled) console.warn("Impossibile leggere i link PDF", error);
    });
    return () => {
      cancelled = true;
    };
  }, [page]);

  useEffect(() => {
    if (!page) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;
    const targetCanvas = pageCanvasRef.current;
    if (!targetCanvas) return;

    const viewport = page.getViewport({ scale: zoom });
    const requestedScale = Math.max(window.devicePixelRatio || 1, 1.25);
    const scaleByWidth = MAX_RENDER_SIDE / viewport.width;
    const scaleByMemory = Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height));
    const outputScale = Math.max(0.1, Math.min(requestedScale, scaleByWidth, scaleByMemory));
    const pixelWidth = Math.max(1, Math.ceil(viewport.width * outputScale));
    const pixelHeight = Math.max(1, Math.ceil(viewport.height * outputScale));
    const cacheKey = [bookId, pageIndex, pixelWidth, pixelHeight].join(":");

    // Scale the last sharp bitmap immediately while the debounced final raster is prepared.
    targetCanvas.style.width = `${viewport.width}px`;
    targetCanvas.style.height = `${viewport.height}px`;
    setPageSize({ width: viewport.width, height: viewport.height });

    const applyCanvas = (source: HTMLCanvasElement) => {
      if (cancelled) return;
      targetCanvas.width = source.width;
      targetCanvas.height = source.height;
      targetCanvas.style.width = `${viewport.width}px`;
      targetCanvas.style.height = `${viewport.height}px`;
      const targetContext = targetCanvas.getContext("2d", { alpha: false });
      if (targetContext) {
        targetContext.imageSmoothingEnabled = true;
        targetContext.imageSmoothingQuality = "high";
        targetContext.drawImage(source, 0, 0);
      }
      setRasterRevision((revision) => revision + 1);
      setPageSize({ width: viewport.width, height: viewport.height });
    };

    const cached = cacheGet(cacheKey);
    if (cached) {
      applyCanvas(cached);
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(() => {
      const stagingCanvas = window.document.createElement("canvas");
      stagingCanvas.width = pixelWidth;
      stagingCanvas.height = pixelHeight;
      const context = stagingCanvas.getContext("2d", { alpha: false });
      if (!context) return;

      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, pixelWidth, pixelHeight);
      const transform: [number, number, number, number, number, number] = [
        outputScale, 0, 0, outputScale, 0, 0,
      ];

      renderTask = page.render({
        canvas: stagingCanvas,
        canvasContext: context,
        viewport,
        transform,
      });

      renderTask.promise.then(() => {
        if (cancelled) return;
        cachePut(cacheKey, stagingCanvas);
        applyCanvas(stagingCanvas);
      }).catch((error: unknown) => {
        if (error && typeof error === "object" && "name" in error && error.name === "RenderingCancelledException") return;
        console.error("Rendering PDF non riuscito", error);
      });
    }, 90);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      renderTask?.cancel();
    };
  }, [page, bookId, pageIndex, zoom]);

  useEffect(() => {
    const canvas = searchCanvasRef.current;
    if (!canvas || !pageSize) return;
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.ceil(pageSize.width * ratio));
    const height = Math.max(1, Math.ceil(pageSize.height * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    canvas.style.width = `${pageSize.width}px`;
    canvas.style.height = `${pageSize.height}px`;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, pageSize.width, pageSize.height);
    if (!page || !searchTerm.trim()) return;

    let cancelled = false;
    const highlight = async () => {
      try {
        const content = await page.getTextContent();
        if (cancelled) return;
        const viewport = page.getViewport({ scale: zoom });
        const query = searchTerm.trim().toLocaleLowerCase();
        context.fillStyle = "rgba(255, 202, 38, 0.38)";
        context.strokeStyle = "rgba(154, 111, 0, 0.34)";
        context.lineWidth = 1;
        for (const item of content.items) {
          if (!("str" in item) || !item.str || !item.transform?.length) continue;
          const value = item.str.toLocaleLowerCase();
          const itemWidth = item.width * zoom;
          const fontHeight = Math.max(7, Math.hypot(item.transform[2], item.transform[3]) * zoom);
          const origin = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
          let from = 0;
          while (from < value.length) {
            const match = value.indexOf(query, from);
            if (match < 0) break;
            const left = origin[0] + itemWidth * match / value.length;
            const top = origin[1] - fontHeight * 0.92;
            const matchWidth = Math.max(3, itemWidth * query.length / value.length);
            const matchHeight = fontHeight * 1.15;
            context.fillRect(left, top, matchWidth, matchHeight);
            context.strokeRect(left, top, matchWidth, matchHeight);
            from = match + Math.max(1, query.length);
          }
        }
      } catch (error) {
        if (!cancelled) console.warn("Impossibile evidenziare i risultati della ricerca", error);
      }
    };
    void highlight();
    return () => { cancelled = true; };
  }, [page, pageSize, zoom, searchTerm]);

  const redrawAnnotations = useCallback(() => {
    const canvas = annotationCanvasRef.current;
    if (!canvas || !pageSize) return;

    const sourceCanvas = pageCanvasRef.current;
    const ratioX = sourceCanvas?.width ? sourceCanvas.width / pageSize.width : Math.max(1, window.devicePixelRatio || 1);
    const ratioY = sourceCanvas?.height ? sourceCanvas.height / pageSize.height : Math.max(1, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.ceil(pageSize.width * ratioX));
    const height = Math.max(1, Math.ceil(pageSize.height * ratioY));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    canvas.style.width = `${pageSize.width}px`;
    canvas.style.height = `${pageSize.height}px`;

    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(ratioX, 0, 0, ratioY, 0, 0);
    context.clearRect(0, 0, pageSize.width, pageSize.height);

    // A page may render only its own annotations; never project or erase marks from other pages.
    for (const annotation of annotations) {
      if (annotation.page_index !== pageIndex) continue;
      if (annotation.kind === "text") {
        const text = String(annotation.payload.text ?? "");
        const x = Number(annotation.payload.x ?? 0) * pageSize.width;
        const y = Number(annotation.payload.y ?? 0) * pageSize.height;
        context.save();
        context.fillStyle = String(annotation.style.color ?? "#25231f");
        context.globalAlpha = Number(annotation.style.opacity ?? 1);
        context.font = `600 ${Math.max(14, Number(annotation.style.width ?? 18) * pageSize.width / 700)}px Manrope, sans-serif`;
        context.fillText(text, x, y);
        context.restore();
        continue;
      }

      const points = annotation.payload.points;
      if (!Array.isArray(points)) continue;
      context.save();
      context.strokeStyle = String(annotation.style.color ?? "#25231f");
      context.globalAlpha = Number(annotation.style.opacity ?? (annotation.kind === "highlight" ? 0.28 : 1));
      context.lineWidth = Math.max(1, Number(annotation.style.width ?? 3) * pageSize.width / 700);
      context.lineCap = "round";
      context.lineJoin = "round";
      drawPath(context, points, pageSize.width, pageSize.height);
      context.restore();
    }

    const draft = draftRef.current;
    if (draft) {
      context.save();
      context.strokeStyle = inkColor;
      context.globalAlpha = draft.kind === "highlight" ? 0.32 : 1;
      context.lineWidth = (draft.kind === "highlight" ? 16 : 3) * pageSize.width / 700;
      context.lineCap = "round";
      context.lineJoin = "round";
      drawPath(context, draft.points, pageSize.width, pageSize.height);
      context.restore();
    }
  }, [annotations, inkColor, pageSize, pageIndex, rasterRevision]);

  useEffect(() => {
    redrawAnnotations();
  }, [redrawAnnotations]);

  const visibleLinks = page && pageSize
    ? pdfLinks.flatMap((link, index) => {
        if (!Array.isArray(link.rect) || link.rect.length !== 4) return [];
        const viewport = page.getViewport({ scale: zoom });
        const firstPoint = viewport.convertToViewportPoint(link.rect[0], link.rect[1]);
        const secondPoint = viewport.convertToViewportPoint(link.rect[2], link.rect[3]);
        const left = Math.min(firstPoint[0], secondPoint[0]);
        const top = Math.min(firstPoint[1], secondPoint[1]);
        const width = Math.abs(secondPoint[0] - firstPoint[0]);
        const height = Math.abs(secondPoint[1] - firstPoint[1]);
        if (width < 2 || height < 2) return [];
        return [{
          key: `${index}-${left}-${top}`,
          left,
          top,
          width,
          height,
          link,
        }];
      })
    : [];

  const activateLink = async (link: PdfLink) => {
    if (link.url) {
      try {
        const url = new URL(link.url);
        if (["http:", "https:", "mailto:"].includes(url.protocol)) {
          onExternalLink(url.toString());
          return;
        }
      } catch {
        // URL non valida: non viene aperta.
      }
    }

    if (link.dest) {
      try {
        const destination = typeof link.dest === "string"
          ? await document.getDestination(link.dest)
          : link.dest;
        const reference = Array.isArray(destination) ? destination[0] : null;
        if (reference && typeof reference === "object" && "num" in reference) {
          const index = await document.getPageIndex(reference as never);
          onNavigate(index);
        }
      } catch (error) {
        console.warn("Destinazione PDF non valida", error);
      }
    }
  };

  const pointFromPointer = (
    canvas: HTMLCanvasElement,
    clientX: number,
    clientY: number,
    pressure: number,
  ): NormalizedPoint => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
      pressure: pressure > 0 ? pressure : 0.5,
    };
  };

  const normalizedPoint = (event: ReactPointerEvent<HTMLCanvasElement>): NormalizedPoint =>
    pointFromPointer(event.currentTarget, event.clientX, event.clientY, event.pressure);

  const eraseAt = (point: NormalizedPoint) => {
    for (const annotation of annotations) {
      if (annotation.page_index !== pageIndex) continue;
      if (erasedIdsRef.current.has(annotation.id)) continue;
      if (pageSize && annotationTouchesPoint(annotation, point, pageSize)) {
        erasedIdsRef.current.add(annotation.id);
        onDelete(annotation.id);
      }
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (tool === "hand" || tool === "link" || !pageSize) return;
    event.preventDefault();
    const point = normalizedPoint(event);

    if (tool === "text") {
      onRequestText(pageIndex, point);
      return;
    }

    event.currentTarget.setPointerCapture(event.pointerId);

    if (tool === "eraser") {
      erasedIdsRef.current.clear();
      eraseAt(point);
      return;
    }

    draftRef.current = {
      kind: tool === "highlighter" ? "highlight" : "ink",
      points: [point],
    };
    redrawAnnotations();
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const coalesced = event.nativeEvent.getCoalescedEvents?.();
    const samples = coalesced?.length ? coalesced : [event.nativeEvent];

    if (tool === "eraser") {
      for (const sample of samples) {
        eraseAt(pointFromPointer(event.currentTarget, sample.clientX, sample.clientY, sample.pressure));
      }
      return;
    }

    const draft = draftRef.current;
    if (!draft) return;
    for (const sample of samples) {
      const point = pointFromPointer(event.currentTarget, sample.clientX, sample.clientY, sample.pressure);
      const previous = draft.points[draft.points.length - 1];
      if (!previous || Math.hypot(point.x - previous.x, point.y - previous.y) > 0.00025) {
        draft.points.push(point);
      }
    }
    redrawAnnotations();
  };

  const cancelStroke = () => {
    erasedIdsRef.current.clear();
    if (!draftRef.current) return;
    draftRef.current = null;
    redrawAnnotations();
  };

  const finishStroke = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (tool === "eraser") {
      erasedIdsRef.current.clear();
      return;
    }
    const draft = draftRef.current;
    if (!draft) return;
    const finalPoint = normalizedPoint(event);
    const previous = draft.points[draft.points.length - 1];
    if (!previous || Math.hypot(finalPoint.x - previous.x, finalPoint.y - previous.y) > 0.00025) {
      draft.points.push(finalPoint);
    }
    draftRef.current = null;
    // Do not clear the live raster here: the parent immediately adopts this stroke optimistically.
    onCreate({
      id: crypto.randomUUID(),
      book_id: bookId,
      page_index: pageIndex,
      kind: draft.kind,
      payload: { points: draft.points },
      style: draft.kind === "highlight"
        ? { color: inkColor, width: 18, opacity: 0.3 }
        : { color: inkColor, width: 3, opacity: 1 },
    });
  };

  const pageAnnotations = annotations.filter((annotation) => annotation.page_index === pageIndex);
  const drawingEnabled = tool !== "hand" && tool !== "link";
  const pageStyle = pageSize ? { width: pageSize.width, height: pageSize.height } : undefined;

  return (
    <div className="pdf-page-wrap" style={pageStyle}>
      <canvas ref={pageCanvasRef} className="pdf-page-canvas" />
      {(tool === "link" || tool === "hand") && (
        <div className="pdf-link-layer">
          {visibleLinks.map(({ key, left, top, width, height, link }) => (
            <button
              key={key}
              className="pdf-link-hitbox"
              style={{ left, top, width, height }}
              title={link.title || link.url || "Vai al collegamento"}
              aria-label={link.title || "Apri collegamento PDF"}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => void activateLink(link)}
            />
          ))}
        </div>
      )}
      <canvas ref={searchCanvasRef} className="search-highlight-canvas" aria-hidden="true" />
      {pageSize && (
        <canvas
          ref={annotationCanvasRef}
          className="annotation-canvas"
          style={{ pointerEvents: drawingEnabled ? "auto" : "none", cursor: tool === "eraser" ? "cell" : tool === "text" ? "text" : "crosshair" }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishStroke}
          onPointerCancel={cancelStroke}
        />
      )}
      {!pageSize && <div className="page-loading"><span className="spinner" /> Rendering pagina {pageIndex + 1}…</div>}
      <span className="page-number">{pageIndex + 1}</span>
      <span className="sr-only">{pageAnnotations.length} annotazioni in questa pagina</span>
    </div>
  );
}
