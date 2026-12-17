import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.mjs?url";
import pdfRendererUrl from "pdfjs-dist/build/pdf.renderer.mjs?url";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist";
import PdfPage from "./components/PdfPage";
import Icon from "./components/Icon";
import type { Annotation, Book, ReaderTool } from "./types";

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
  const [stageWidth, setStageWidth] = useState(900);
  const [tool, setTool] = useState<ReaderTool>("hand");
  const [inkColor, setInkColor] = useState("#25231f");
  const [darkMode, setDarkMode] = useState(true);
  const [searchText, setSearchText] = useState("");
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const [searchCount, setSearchCount] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pageInputRef = useRef<HTMLInputElement>(null);
  const loadingTaskRef = useRef<PDFDocumentLoadingTask | null>(null);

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
      const width = entries[0]?.contentRect.width;
      if (width) setStageWidth(width);
    });
    observer.observe(element);
    return (
    <main className={darkMode ? "app-shell dark" : "app-shell light"}>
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
              key={book.id} onClick={() => setSelectedBook(book)} title={book.original_name}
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
          <div className="breadcrumbs">
            <span>Libreria</span><span className="crumb-separator">/</span>
            <strong>{selectedBook?.title ?? "Reader"}</strong>
          </div>
          <div className="topbar-actions">
            <span className="local-label"><i /><span>Salvato in locale</span></span>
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
              <div className="tool-group">
                <button className={tool === "hand" ? "tool active" : "tool"} onClick={() => setTool("hand")} title="Mano: navigazione" aria-label="Mano: navigazione"><Icon name="panTool" size={20} /></button>
                <button className={tool === "link" ? "tool active" : "tool"} onClick={() => setTool("link")} title="Link: apri collegamenti PDF" aria-label="Apri collegamenti PDF"><Icon name="link" size={20} /></button>
                <button className={tool === "pen" ? "tool active" : "tool"} onClick={() => setTool("pen")} title="Penna" aria-label="Penna"><Icon name="pen" size={20} /></button>
                <button className={tool === "highlighter" ? "tool active" : "tool"} onClick={() => setTool("highlighter")} title="Evidenziatore" aria-label="Evidenziatore"><Icon name="highlighter" size={20} /></button>
                <button className={tool === "text" ? "tool active" : "tool"} onClick={() => setTool("text")} title="Testo" aria-label="Testo"><Icon name="textFields" size={20} /></button>
                <button className={tool === "eraser" ? "tool active" : "tool"} onClick={() => setTool("eraser")} title="Gomma" aria-label="Gomma"><Icon name="eraser" size={20} /></button>
                <span className="toolbar-divider" />
                <label className="color-picker" title="Colore penna">
                  <input type="color" value={inkColor} onChange={(event) => setInkColor(event.target.value)} />
                  <span style={{ background: inkColor }} />
                </label>
              </div>

              <div className="tool-group right-tools">
                <div className="search-box">
                  <Icon name="search" size={18} />
                  <input value={searchText} onChange={(event) => setSearchText(event.target.value)}
                    onKeyDown={(event) => { if (event.key === "Enter") void searchCurrentPage(); }}
                    placeholder="Cerca in questa pagina" aria-label="Cerca nel testo della pagina corrente" />
                  {searchCount !== null && <small>{searchCount}</small>}
                </div>
                <div className="layout-switcher" aria-label="Layout delle pagine">
                  <button className={layout === "auto" ? "layout-button active" : "layout-button"} onClick={() => setLayout("auto")} title="Layout automatico" aria-label="Layout automatico"><span className="layout-auto-label">A</span></button>
                  <button className={layout === "single" ? "layout-button active" : "layout-button"} onClick={() => setLayout("single")} title="Pagina singola" aria-label="Pagina singola"><Icon name="pages" size={19} /></button>
                  <button className={layout === "double" ? "layout-button active" : "layout-button"} onClick={() => { setLayout("double"); setActivePage((page) => page === 0 ? 0 : page % 2 === 1 ? page : page - 1); }} title="Doppia pagina" aria-label="Doppia pagina"><Icon name="agenda" size={19} /></button>
                </div>
              </div>
            </div>

            <div className="reader-main">
              <div className="page-nav">
                <button onClick={goPrevious} disabled={activePage <= 0} title="Pagina precedente" aria-label="Pagina precedente"><Icon name="chevronLeft" size={19} /></button>
                <input ref={pageInputRef} type="number" min={1} max={numPages || 1}
                  value={visiblePages.length ? visiblePages[0] + 1 : 1}
                  onChange={(event) => { const value = Number(event.target.value); if (value >= 1 && value <= numPages) goToPage(value - 1); }}
                  aria-label="Numero pagina" />
                <span>/ {numPages || "—"}</span>
                <button onClick={goNext} disabled={!numPages || !canGoNext} title="Pagina successiva" aria-label="Pagina successiva"><Icon name="chevronRight" size={19} /></button>
              </div>

              <div className="reader-stage" ref={stageRef}
                onWheel={(event) => {
                  if (!event.ctrlKey && !event.metaKey) return;
                  event.preventDefault();
                  const factor = Math.exp(-event.deltaY * 0.002);
                  setZoom((current) => Math.min(4, Math.max(0.4, current * factor)));
                }}>
                {loading && <div className="stage-message"><span className="spinner" /> Apertura del libro…</div>}
                {pdf && (
                  <div className={doubleSpread ? "page-spread double" : "page-spread"}>
                    {visiblePages.map((pageIndex) => (
                      <PdfPage key={`${selectedBook.id}-${pageIndex}`} document={pdf} bookId={selectedBook.id}
                        pageIndex={pageIndex} zoom={renderScale} annotations={annotations} tool={tool} inkColor={inkColor}
                        onCreate={(annotation) => void saveAnnotation(annotation)}
                        onDelete={(annotationId) => void deleteAnnotation(annotationId)} onNavigate={goToPage} />
                    ))}
                  </div>
                )}
                {!loading && !pdf && <div className="stage-message">Il PDF non è disponibile.</div>}
              </div>

              <footer className="reader-footer">
                <span>Pagina {activePageLabel} di {numPages}</span>
                <div className="zoom-controls">
                  <button onClick={() => setZoom((value) => Math.max(0.4, Number((value - 0.1).toFixed(2))))} title="Riduci zoom" aria-label="Riduci zoom"><Icon name="zoomOut" size={18} /></button>
                  <button className="zoom-value" onClick={() => setZoom(1)} title="Adatta alla pagina">{Math.round(zoom * 100)}%</button>
                  <button onClick={() => setZoom((value) => Math.min(4, Number((value + 0.1).toFixed(2))))} title="Aumenta zoom" aria-label="Aumenta zoom"><Icon name="zoomIn" size={18} /></button>
                </div>
                <span>{tool === "hand" ? "Mano" : tool === "link" ? "Collegamenti PDF" : "Strumento: " + tool}</span>
              </footer>
            </div>
          </>
        )}

        {status && <div className="status-toast" role="status">{status}</div>}
      </section>
    </main>
  );
}
