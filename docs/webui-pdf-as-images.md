# WebUI PDF-as-Images Support

Strata's WebUI now supports attaching or dropping `.pdf` files when the active model supports vision (`health.images`). Each PDF page is rendered server-side to JPEG via `pdftoppm` and attached as a standard image input.

## Server Endpoint: `POST /pdf-pages`

Implemented in `terminal/serve/server.py` (`_pdf_pages`).

* **Auth & origin check**: Protected by standard API key authorization and `_own_page(...)`.
* **Request JSON**:
  ```json
  {
    "name": "paper.pdf",
    "data": "data:application/pdf;base64,...",
    "dpi": 150,
    "max_pages": 20
  }
  ```
* **Validation & limits**:
  * Decoded PDF size limit: `32 MiB` (must start with `%PDF-`).
  * `dpi`: clamped to `72..250` (default from `STRATA_PDF_DPI`, fallback `150`).
  * `max_pages`: clamped to `1..40` (default from `STRATA_PDF_MAX_PAGES`, fallback `20`).
  * Requires `pdftoppm` (poppler) in `PATH`; uses `pdfinfo` if available to report `total_pages` and `truncated`.
* **Response JSON**:
  ```json
  {
    "name": "paper.pdf",
    "pages": [
      {
        "name": "paper_p1.jpg",
        "size": 123456,
        "url": "data:image/jpeg;base64,..."
      }
    ],
    "total_pages": 5,
    "truncated": false
  }
  ```

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `STRATA_PDF_DPI` | `150` | Default rendering DPI for PDF pages (`72..250`) |
| `STRATA_PDF_MAX_PAGES` | `20` | Default max pages rendered per PDF (`1..40`) |

## WebUI Behavior

Implemented in `terminal/serve/web/app.js`.

* Accepts `application/pdf` or `.pdf` files up to `25 MB` via the attach button or drag-and-drop.
* Shows a loading chip while `POST /pdf-pages` renders the pages.
* Replaces the placeholder with standard `{kind: "image", name, size, url, thumb}` attachments so previews, individual page removal, chat history persistence, and vision submission work identically to regular images.
* Displays a warning toast if the PDF had more pages than `max_pages`.
