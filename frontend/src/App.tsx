import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.mjs?url";
import pdfRendererUrl from "pdfjs-dist/build/pdf.renderer.mjs?url";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import PdfPage from "./components/PdfPage";
import Icon from "./components/Icon";
import type { Annotation, Book, NormalizedPoint, ReaderTool } from "./types";

type AnnotationDraft = Omit<Annotation, "created_at" | "updated_at" | "origin_device_id" | "revision" | "deleted_at" | "deletion_scope" | "user_confirmed">;

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
GlobalWorkerOptions.rendererSrc = pdfRendererUrl;

const formatSize = (bytes: number) => {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

export default function App() {
  const [books, setBooks] = useState<Book[]>([]);
  const [selectedBook, setSelectedBook] = useState<Book | null>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [readingStateLoaded, setReadingStateLoaded] = useState(false);
  const [activePage, setActivePage] = useState(0);
  const [layout, setLayout] = useState<"auto" | "single" | "double">("auto");
  const [zoom, setZoom] = useState(1);
  const [pageUnitWidth, setPageUnitWidth] = useState(595);
  const [pageUnitHeight, setPageUnitHeight] = useState(842);
  const [stageWidth, setStageWidth] = useState(900);
  const [stageHeight, setStageHeight] = useState(640);
  const [libraryOpen, setLibraryOpen] = useState(true);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [turnDirection, setTurnDirection] = useState<"next" | "previous">("next");
  const [pendingSaves, setPendingSaves] = useState(0);
  const [saveError, setSaveError] = useState("");
  const chromeTimerRef = useRef<number | null>(null);
  const pendingAnnotationIdsRef = useRef(new Set<string>());
  const pendingDeletionIdsRef = useRef(new Set<string>());
  const annotationsLoadedRef = useRef(false);
  const [tool, setTool] = useState<ReaderTool>("hand");
  const [inkColor, setInkColor] = useState("#25231f");
  const [darkMode, setDarkMode] = useState(true);
  const [searchText, setSearchText] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const [searchCount, setSearchCount] = useState<number | null>(null);
  const [searchSubmitted, setSearchSubmitted] = useState("");
  const [pendingText, setPendingText] = useState<{ pageIndex: number; point: NormalizedPoint } | null>(null);
  const [textDraft, setTextDraft] = useState("");
  const [pendingExternalUrl, setPendingExternalUrl] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pageInputRef = useRef<HTMLInputElement>(null);
  const loadingTaskRef = useRef<PDFDocumentLoadingTask | null>(null);

  const revealChrome = useCallback(() => {
    setChromeVisible(true);
    if (chromeTimerRef.current !== null) {
      window.clearTimeout(chromeTimerRef.current);
      chromeTimerRef.current = null;
    }
    if (selectedBook && tool === "hand") {
      chromeTimerRef.current = window.setTimeout(() => {
        setChromeVisible(false);
        chromeTimerRef.current = null;
      }, 2800);
    }
  }, [selectedBook?.id, tool]);

  useEffect(() => {
    if (!selectedBook || tool !== "hand") {
      setChromeVisible(true);
      if (chromeTimerRef.current !== null) {
        window.clearTimeout(chromeTimerRef.current);
        chromeTimerRef.current = null;
      }
      return;
    }
    revealChrome();
    return () => {
      if (chromeTimerRef.current !== null) {
        window.clearTimeout(chromeTimerRef.current);
        chromeTimerRef.current = null;
      }
    };
  }, [selectedBook?.id, tool, revealChrome]);

  const refreshBooks = useCallback(async () => {
    try {
      const response = await fetch("/api/books");
      if (!response.ok) throw new Error("Libreria non disponibile");
      const data = (await response.json()) as Book[];
      setBooks(data);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Errore di connessione al server");
    }
  }, []);

  useEffect(() => {
    void refreshBooks();
  }, [refreshBooks]);

  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      if (rect.width) setStageWidth(rect.width);
      if (rect.height) setStageHeight(rect.height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [pdf]);

  useEffect(() => {
    if (!selectedBook) {
      setPdf(null);
      setNumPages(0);
      setAnnotations([]);
      setReadingStateLoaded(false);
      return;
    }

    let disposed = false;
    setLoading(true);
    setStatus("");
    setReadingStateLoaded(false);
    setPdf(null);
    setAnnotations([]);
    pendingAnnotationIdsRef.current.clear();
    pendingDeletionIdsRef.current.clear();
    annotationsLoadedRef.current = false;
    setActivePage(0);
    setZoom(1);

    const task = getDocument({
      url: `/api/books/${selectedBook.id}/file`,
      cMapUrl: "/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/pdfjs/standard_fonts/",
      wasmUrl: "/pdfjs/wasm/",
      iccUrl: "/pdfjs/iccs/",
      useWorkerFetch: true,
    });
    loadingTaskRef.current = task;
    task.promise.then(async (loadedPdf) => {
      if (disposed) {
        await task.destroy();
        return;
      }
      setPdf(loadedPdf);
      setNumPages(loadedPdf.numPages);
      setLoading(false);
      const firstPage = await loadedPdf.getPage(1);
      if (!disposed) {
        const baseViewport = firstPage.getViewport({ scale: 1 });
        setPageUnitWidth(baseViewport.width);
        setPageUnitHeight(baseViewport.height);
      }
    }).catch((error: unknown) => {
      if (!disposed) {
        setLoading(false);
        setStatus(error instanceof Error ? error.message : "Impossibile aprire il PDF");
      }
    });

    fetch(`/api/books/${selectedBook.id}/reading-state`)
      .then(async (response) => {
        if (!response.ok) throw new Error("Impossibile caricare la posizione di lettura");
        return await response.json() as { page_index: number; zoom: number; layout: "auto" | "single" | "double" };
      })
      .then((state) => {
        if (!disposed) {
          setLayout(state.layout);
          setZoom(state.zoom);
          setActivePage(state.layout === "double" && state.page_index > 0 && state.page_index % 2 === 0
            ? state.page_index - 1
            : state.page_index);
          setReadingStateLoaded(true);
        }
      })
      .catch((error: unknown) => {
        if (!disposed) {
          setReadingStateLoaded(true);
          setStatus(error instanceof Error ? error.message : "Errore nel caricamento della posizione di lettura");
        }
      });

    fetch(`/api/books/${selectedBook.id}/annotations`)
      .then(async (response) => {
        if (!response.ok) throw new Error("Impossibile caricare le annotazioni");
        return (await response.json()) as Annotation[];
      })
      .then((items) => {
        if (!disposed) {
          setAnnotations((current) => {
            const serverItems = items.filter((item) => !pendingDeletionIdsRef.current.has(item.id));
            const serverIds = new Set(serverItems.map((item) => item.id));
            const pendingLocal = current.filter((item) =>
              pendingAnnotationIdsRef.current.has(item.id) &&
              !pendingDeletionIdsRef.current.has(item.id) &&
              !serverIds.has(item.id)
            );
            return [...serverItems, ...pendingLocal];
          });
          annotationsLoadedRef.current = true;
          pendingAnnotationIdsRef.current.clear();
        }
      })
      .catch((error: unknown) => {
        if (!disposed) setStatus(error instanceof Error ? error.message : "Errore nel caricamento delle annotazioni");
      });

    return () => {
      disposed = true;
      if (loadingTaskRef.current === task) loadingTaskRef.current = null;
      void task.destroy();
    };
  }, [selectedBook?.id]);

  useEffect(() => {
    if (!selectedBook || !pdf || !readingStateLoaded) return;
    const timeout = window.setTimeout(() => {
      void fetch(`/api/books/${selectedBook.id}/reading-state`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ page_index: activePage, zoom, layout }),
      }).catch((error: unknown) => {
        console.warn("Posizione di lettura non salvata", error);
      });
    }, 350);
    return () => window.clearTimeout(timeout);
  }, [selectedBook?.id, pdf, readingStateLoaded, activePage, zoom, layout]);

  const isDoubleLayout = layout === "double" || (layout === "auto" && stageWidth >= pageUnitWidth * 2 + 64);

  const visiblePages = useMemo(() => {
    if (!numPages) return [];
    if (!isDoubleLayout || activePage === 0) return [activePage];
    const first = activePage % 2 === 1 ? activePage : activePage - 1;
    return [first, first + 1].filter((pageIndex) => pageIndex < numPages);
  }, [activePage, isDoubleLayout, numPages]);

  useEffect(() => {
    if (isDoubleLayout && activePage > 0 && activePage % 2 === 0) {
      setActivePage(activePage - 1);
    }
  }, [isDoubleLayout, activePage]);

  const doubleSpread = isDoubleLayout && activePage > 0;
  const canGoNext = isDoubleLayout
    ? (activePage === 0 ? numPages > 1 : activePage + 2 < numPages)
    : activePage < numPages - 1;
  const spreadWidth = pageUnitWidth * (doubleSpread ? 2 : 1) + (doubleSpread ? 16 : 0);
  const widthFit = (stageWidth - 28) / spreadWidth;
  const heightFit = (stageHeight - 24) / pageUnitHeight;
  const fitScale = Math.min(widthFit, heightFit, 1.7);
  const renderScale = Math.max(0.25, fitScale * zoom);

  const normalizePage = (pageIndex: number) => {
    const bounded = Math.min(Math.max(0, pageIndex), Math.max(0, numPages - 1));
    if (isDoubleLayout && bounded > 0) return bounded % 2 === 1 ? bounded : bounded - 1;
    return bounded;
  };

  const goToPage = (pageIndex: number) => {
    const nextPage = normalizePage(pageIndex);
    setTurnDirection(nextPage >= activePage ? "next" : "previous");
    setActivePage(nextPage);
    stageRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    revealChrome();
  };

  const goNext = () => {
    if (activePage === 0 && isDoubleLayout) goToPage(1);
    else goToPage(activePage + (isDoubleLayout ? 2 : 1));
  };

  const goPrevious = () => {
    if (isDoubleLayout && activePage <= 1) goToPage(0);
    else goToPage(activePage - (isDoubleLayout ? 2 : 1));
  };

  const handleUpload = async (file?: File) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".pdf")) {
      setStatus("Scegli un file PDF.");
      return;
    }
    setLoading(true);
    setStatus("Importazione del libro…");
    const formData = new FormData();
    formData.append("file", file);
    try {
      const response = await fetch("/api/books", { method: "POST", body: formData });
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail ?? "Importazione non riuscita");
      await refreshBooks();
      setStatus(result.duplicate ? "Questo PDF è già presente nella libreria." : "Libro aggiunto alla libreria.");
      setLibraryOpen(false);
      setSelectedBook(result as Book);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Importazione non riuscita");
    } finally {
      setLoading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const saveAnnotation = async (draft: AnnotationDraft) => {
    if (!selectedBook) return;
    const timestamp = new Date().toISOString();
    const optimistic: Annotation = {
      ...draft,
      created_at: timestamp,
      updated_at: timestamp,
      origin_device_id: "pending-local",
      revision: 0,
      deleted_at: null,
      deletion_scope: "device_only",
      user_confirmed: false,
    };

    // Disegno e testo compaiono subito: non devono sparire mentre il NAS risponde.
    pendingAnnotationIdsRef.current.add(draft.id);
    pendingDeletionIdsRef.current.delete(draft.id);
    setAnnotations((current) => [...current.filter((item) => item.id !== draft.id), optimistic]);
    setPendingSaves((count) => count + 1);

    try {
      const response = await fetch(
        `/api/books/${selectedBook.id}/annotations/${draft.id}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            page_index: draft.page_index,
            kind: draft.kind,
            payload: draft.payload,
            style: draft.style,
          }),
        },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail ?? "Salvataggio annotazione non riuscito");
      const saved = result as Annotation;
      if (annotationsLoadedRef.current) pendingAnnotationIdsRef.current.delete(saved.id);
      if (!pendingDeletionIdsRef.current.has(saved.id)) {
        setAnnotations((current) => [...current.filter((item) => item.id !== saved.id), saved]);
      }
      setSaveError("");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Errore nel salvataggio";
      setSaveError(message);
      setStatus(`Annotazione visibile ma non salvata sul NAS: ${message}`);
    } finally {
      setPendingSaves((count) => Math.max(0, count - 1));
    }
  };

  const deleteAnnotation = async (annotationId: string) => {
    if (!selectedBook) return;
    const previous = annotations.find((item) => item.id === annotationId);
    // L'oggetto scompare sotto la gomma subito, senza attendere la risposta HTTP.
    pendingDeletionIdsRef.current.add(annotationId);
    setAnnotations((current) => current.filter((item) => item.id !== annotationId));
    setPendingSaves((count) => count + 1);
    try {
      const response = await fetch(
        `/api/books/${selectedBook.id}/annotations/${annotationId}`,
        { method: "DELETE" },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail ?? "Non è stato possibile rimuovere l'annotazione");
      setSaveError("");
    } catch (error) {
      pendingDeletionIdsRef.current.delete(annotationId);
      if (previous) {
        setAnnotations((current) => current.some((item) => item.id === annotationId)
          ? current
          : [...current, previous]);
      }
      const message = error instanceof Error ? error.message : "Errore durante l'eliminazione";
      setSaveError(message);
      setStatus(`Eliminazione non riuscita: ${message}`);
    } finally {
      setPendingSaves((count) => Math.max(0, count - 1));
    }
  };

  useEffect(() => {
    if (!pdf || !searchSubmitted.trim()) {
      setSearchCount(null);
      return;
    }
    let cancelled = false;
    const runSearch = async () => {
      try {
        const currentPage = await pdf.getPage(activePage + 1);
        const content = await currentPage.getTextContent();
        const query = searchSubmitted.trim().toLocaleLowerCase();
        let count = 0;
        for (const item of content.items) {
          if (!("str" in item)) continue;
          const value = item.str.toLocaleLowerCase();
          let offset = 0;
          while (offset < value.length) {
            const match = value.indexOf(query, offset);
            if (match < 0) break;
            count += 1;
            offset = match + Math.max(1, query.length);
          }
        }
        if (!cancelled) setSearchCount(count);
      } catch {
        if (!cancelled) {
          setSearchCount(null);
          setStatus("Ricerca non disponibile per questa pagina.");
        }
      }
    };
    void runSearch();
    return () => { cancelled = true; };
  }, [pdf, activePage, searchSubmitted]);

  const searchCurrentPage = () => setSearchSubmitted(searchText.trim());

  const submitPendingText = () => {
    const value = textDraft.trim();
    if (!pendingText || !selectedBook || !value) return;
    void saveAnnotation({
      id: crypto.randomUUID(),
      book_id: selectedBook.id,
      page_index: pendingText.pageIndex,
      kind: "text",
      payload: { text: value, x: pendingText.point.x, y: pendingText.point.y },
      style: { color: inkColor, width: 18, opacity: 1 },
    });
    setPendingText(null);
    setTextDraft("");
  };

  const confirmExternalLink = () => {
    if (!pendingExternalUrl) return;
    window.open(pendingExternalUrl, "_blank", "noopener,noreferrer");
    setPendingExternalUrl(null);
  };

  const activePageLabel = visiblePages.length > 1
    ? `${visiblePages[0] + 1}–${visiblePages[visiblePages.length - 1] + 1}`
    : `${(visiblePages[0] ?? 0) + 1}`;

  return (
    <main className={[
      "app-shell",
      darkMode ? "dark" : "light",
      selectedBook ? "reading" : "",
      selectedBook && !libraryOpen ? "library-hidden" : "",
      selectedBook && !chromeVisible ? "chrome-hidden" : "",
    ].filter(Boolean).join(" ")}
      onPointerMove={revealChrome}
      onPointerDown={revealChrome}
      onKeyDown={revealChrome}>
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-mark" src="/brand/virgola-mark.svg" alt="" />
          <div className="brand-copy"><strong>Virgola</strong><span>Reader</span></div>
        </div>

        <button className="library-add" onClick={() => fileInputRef.current?.click()} disabled={loading}>
          <Icon name="add" size={20} /><span>Aggiungi PDF</span>
        </button>
        <input ref={fileInputRef} className="visually-hidden" type="file" accept="application/pdf,.pdf"
          onChange={(event) => void handleUpload(event.target.files?.[0])} />

        <div className="sidebar-heading">
          <span>La tua libreria</span><span className="book-count">{books.length}</span>
        </div>
        <div className="book-list">
          {books.map((book) => (
            <button className={selectedBook?.id === book.id ? "book-item active" : "book-item"}
              key={book.id} onClick={() => { setSelectedBook(book); setLibraryOpen(false); }} title={book.original_name}
              aria-current={selectedBook?.id === book.id ? "page" : undefined}>
              <span className="book-cover"><Icon name="autoStories" size={22} /><span>PDF</span></span>
              <span className="book-meta"><strong>{book.title}</strong><small>{formatSize(book.size_bytes)}</small></span>
            </button>
          ))}
          {!books.length && <p className="empty-library">Qui compariranno i tuoi libri PDF.</p>}
        </div>

        <div className="sidebar-footer">
          <span className="offline-indicator"><i /> Locale e offline</span>
          <small>I file e le annotazioni restano su questo NAS.</small>
        </div>
      </aside>

      <section className="workspace">
        <header className="topbar">
          <div className="topbar-leading">
            {selectedBook && (
              <button
                className="library-toggle"
                onClick={() => setLibraryOpen((open) => !open)}
                aria-expanded={libraryOpen}
                aria-label={libraryOpen ? "Nascondi la libreria" : "Mostra la libreria"}
                title={libraryOpen ? "Nascondi la libreria" : "Mostra la libreria"}
              >
                <Icon name="autoStories" size={19} />
                <span>Libreria</span>
              </button>
            )}
            <div className="breadcrumbs">
              <strong>{selectedBook?.title ?? "Reader"}</strong>
            </div>
          </div>
          <div className="topbar-actions">
            <span
              className={`local-label ${saveError ? "save-error" : pendingSaves > 0 ? "save-pending" : "save-ok"}`}
              title={saveError || (pendingSaves > 0 ? "Salvataggio delle annotazioni sul NAS" : "Tutte le modifiche sono state salvate")}
              role="status"
              aria-live="polite"
            >
              <i />
              <span>{saveError ? "Da salvare" : pendingSaves > 0 ? "Salvataggio…" : "Salvato"}</span>
            </span>
            <button className="icon-button theme-toggle"
              title={darkMode ? "Attiva modalità chiara" : "Attiva modalità scura"}
              aria-label={darkMode ? "Attiva modalità chiara" : "Attiva modalità scura"}
              onClick={() => setDarkMode((value) => !value)}>
              <Icon name={darkMode ? "lightMode" : "darkMode"} size={20} />
            </button>
          </div>
        </header>

        {!selectedBook && (
          <section className="welcome">
            <img className="welcome-mark" src="/brand/virgola-mark.svg" alt="" />
            <p className="eyebrow">Il tuo spazio di lettura</p>
            <h1>I tuoi libri,<br /><em>senza distrazioni.</em></h1>
            <p className="welcome-copy">Un lettore PDF locale, nitido e tranquillo. I tuoi file e le tue annotazioni restano sul tuo NAS.</p>
            <button className="primary-button" onClick={() => fileInputRef.current?.click()}>
              <Icon name="add" size={20} /><span>Aggiungi il primo libro</span>
            </button>
            <div className="welcome-footnote"><i /> Funziona anche senza connessione Internet</div>
          </section>
        )}

        {selectedBook && (
          <>
            <div className="reader-toolbar">
              <div className="palette-surface">
                <div className="tool-group">
                  <button className={tool === "hand" ? "tool active" : "tool"}
                    onClick={() => setTool("hand")} title="Mano / Link" aria-label="Mano / Link">
                    <Icon name="panTool" size={22} />
                  </button>
                </div>
                <span className="toolbar-divider" />
                <div className="tool-group">
                  <button className={tool === "pen" ? "tool active" : "tool"}
                    onClick={() => setTool("pen")} title="Penna" aria-label="Penna">
                    <Icon name="pen" size={22} />
                  </button>
                  <button className={tool === "highlighter" ? "tool active" : "tool"}
                    onClick={() => setTool("highlighter")} title="Evidenziatore" aria-label="Evidenziatore">
                    <Icon name="highlighter" size={22} />
                  </button>
                  <button className={tool === "text" ? "tool active" : "tool"}
                    onClick={() => setTool("text")} title="Testo" aria-label="Testo">
                    <Icon name="textFields" size={22} />
                  </button>
                  <button className={tool === "eraser" ? "tool active" : "tool"}
                    onClick={() => setTool("eraser")} title="Gomma" aria-label="Gomma">
                    <Icon name="eraser" size={22} />
                  </button>
                </div>
                <span className="toolbar-divider" />
                <label className="color-picker" title="Colore dello strumento">
                  <input type="color" value={inkColor} onChange={(event) => setInkColor(event.target.value)} />
                  <span style={{ background: inkColor }} />
                </label>
              </div>

              <div className="reader-actions">
                <div className="search-box">
                  <Icon name="search" size={20} />
                  <input value={searchText}
                    onChange={(event) => setSearchText(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void searchCurrentPage();
                      if (event.key === "Escape") { setSearchText(""); setSearchSubmitted(""); }
                    }}
                    placeholder="Cerca in questa pagina"
                    aria-label="Cerca nella pagina corrente" />
                  {searchCount !== null && <span className="search-count">{searchCount}</span>}
                  <button className="search-submit" onClick={searchCurrentPage} title="Cerca nella pagina" aria-label="Cerca nella pagina">
                    <Icon name="chevronRight" size={18} />
                  </button>
                </div>
                <div className="layout-switcher" role="group" aria-label="Layout delle pagine">
                  <button className={layout === "auto" ? "layout-button active" : "layout-button"}
                    onClick={() => setLayout("auto")} aria-pressed={layout === "auto"}>Auto</button>
                  <button className={layout === "single" ? "layout-button active" : "layout-button"}
                    onClick={() => setLayout("single")} aria-pressed={layout === "single"}>1 pagina</button>
                  <button className={layout === "double" ? "layout-button active" : "layout-button"}
                    onClick={() => { setLayout("double"); setActivePage((page) => page === 0 ? 0 : page % 2 === 1 ? page : page - 1); }}
                    aria-pressed={layout === "double"}>2 pagine</button>
                </div>
              </div>
            </div>

            <div className="reader-main">
              <div className="reader-stage" ref={stageRef}
                onWheel={(event) => {
                  if (!event.ctrlKey && !event.metaKey) return;
                  event.preventDefault();
                  const factor = Math.exp(-event.deltaY * 0.002);
                  setZoom((current) => Math.min(4, Math.max(0.4, current * factor)));
                }}>
                {loading && <div className="stage-message"><span className="spinner" /> Apertura del libro…</div>}
                {pdf && (
                  <div
                    key={`${selectedBook.id}-${visiblePages.join("-")}`}
                    className={`page-spread ${doubleSpread ? "double" : "single"} turn-${turnDirection}`}
                  >
                    {visiblePages.map((pageIndex) => (
                      <PdfPage key={`${selectedBook.id}-${pageIndex}`} document={pdf} bookId={selectedBook.id}
                        pageIndex={pageIndex} zoom={renderScale} annotations={annotations} tool={tool} inkColor={inkColor}
                        searchTerm={pageIndex === activePage ? searchSubmitted : ""}
                        onCreate={(annotation) => void saveAnnotation(annotation)}
                        onDelete={(annotationId) => void deleteAnnotation(annotationId)}
                        onNavigate={goToPage}
                        onRequestText={(targetPage, point) => { setPendingText({ pageIndex: targetPage, point }); setTextDraft(""); }}
                        onExternalLink={setPendingExternalUrl} />
                    ))}
                  </div>
                )}
                {!loading && !pdf && <div className="stage-message">Il PDF non è disponibile.</div>}

                <footer className="reader-footer" aria-label="Navigazione del libro">
                  <div className="footer-pages">
                    <button onClick={goPrevious} disabled={activePage <= 0} title="Pagina precedente" aria-label="Pagina precedente">
                      <Icon name="chevronLeft" size={19} />
                    </button>
                    <input
                      ref={pageInputRef}
                      type="number"
                      min={1}
                      max={numPages || 1}
                      value={visiblePages.length ? visiblePages[0] + 1 : 1}
                      onChange={(event) => {
                        const value = Number(event.target.value);
                        if (value >= 1 && value <= numPages) goToPage(value - 1);
                      }}
                      aria-label="Numero pagina"
                    />
                    <span className="footer-total">di {numPages || "—"}</span>
                    <button onClick={goNext} disabled={!numPages || !canGoNext} title="Pagina successiva" aria-label="Pagina successiva">
                      <Icon name="chevronRight" size={19} />
                    </button>
                  </div>
                  <span className="footer-divider" />
                  <div className="zoom-controls">
                    <button onClick={() => setZoom((value) => Math.max(0.4, Number((value - 0.1).toFixed(2))))} title="Riduci zoom" aria-label="Riduci zoom"><Icon name="zoomOut" size={18} /></button>
                    <button className="zoom-value" onClick={() => setZoom(1)} title="Adatta alla pagina">{Math.round(renderScale * 100)}%</button>
                    <button onClick={() => setZoom((value) => Math.min(4, Number((value + 0.1).toFixed(2))))} title="Aumenta zoom" aria-label="Aumenta zoom"><Icon name="zoomIn" size={18} /></button>
                  </div>
                </footer>
              </div>
            </div>
          </>
        )}

        {pendingText && (
          <div className="dialog-scrim" onMouseDown={() => setPendingText(null)}>
            <section className="m3-dialog" role="dialog" aria-modal="true" aria-labelledby="text-dialog-title"
              onMouseDown={(event) => event.stopPropagation()}>
              <div className="dialog-heading">
                <span className="dialog-eyebrow">ANNOTAZIONE · PAGINA {pendingText.pageIndex + 1}</span>
                <h2 id="text-dialog-title">Inserisci testo</h2>
                <p>Il testo verrà aggiunto nel punto che hai toccato.</p>
              </div>
              <textarea className="dialog-textarea" value={textDraft} autoFocus rows={3}
                placeholder="Scrivi un appunto…"
                onChange={(event) => setTextDraft(event.target.value)}
                onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key === "Enter") submitPendingText(); }} />
              <div className="dialog-actions">
                <button className="text-button" onClick={() => setPendingText(null)}>Annulla</button>
                <button className="filled-button" disabled={!textDraft.trim()} onClick={submitPendingText}>Inserisci</button>
              </div>
            </section>
          </div>
        )}

        {pendingExternalUrl && (
          <div className="dialog-scrim" onMouseDown={() => setPendingExternalUrl(null)}>
            <section className="m3-dialog" role="alertdialog" aria-modal="true" aria-labelledby="external-dialog-title"
              onMouseDown={(event) => event.stopPropagation()}>
              <div className="dialog-heading">
                <span className="dialog-eyebrow">COLLEGAMENTO ESTERNO</span>
                <h2 id="external-dialog-title">Aprire questo link?</h2>
                <p className="external-url">{pendingExternalUrl}</p>
                <p>Il collegamento verrà aperto in una nuova scheda del browser.</p>
              </div>
              <div className="dialog-actions">
                <button className="text-button" onClick={() => setPendingExternalUrl(null)}>Annulla</button>
                <button className="filled-button" onClick={confirmExternalLink}>Apri collegamento</button>
              </div>
            </section>
          </div>
        )}

        {status && <div className="status-toast" role="status">{status}</div>}
      </section>
    </main>
  );
}
