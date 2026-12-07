# Technical Details for EPUB Processing

## EPUB Structure

EPUB files are ZIP archives with specific structure:

- **Content location:** Typically in `OEBPS/` or `OPS/` directory
- **Metadata:** `content.opf` file contains book metadata
- **Navigation:**
  - EPUB 2: `toc.ncx` file
  - EPUB 3: Navigation document
- **Chapter files:** Usually XHTML with heading tags

## Dependencies

- Python 3.x (for running extraction script)
- Standard library only — no external packages required

## File Parsing Approaches

### XML Navigation
```bash
xmllint --xpath "//h1/text()" chapter.xhtml
```

### Regex Extraction
```bash
grep -oP '<h[1-6][^>]*>\K[^<]+' chapter.xhtml
```

### HTML Entity Handling
- Clean HTML entities and formatting
- Remove inline styles and scripts
- Preserve semantic structure

## Output Directory Structure

After running the skill on `my_book.epub`:

```text
my_book/                        # output_dir (next to the EPUB file)
├── toc.txt                     # Book table of contents
├── chapter_01.txt              # Cleaned chapter text
├── chapter_02.txt
├── ...
├── chapter_01_outline.md       # Generated outlines (user-selected)
├── chapter_02_outline.md
└── book_complete_outline.md    # Book-level outline (only if requested)
```

## Extraction Workflow

1. Extract EPUB ZIP → `output_dir/_epub_extracted/` (temporary)
2. Locate OPF file via `META-INF/container.xml`
3. Parse OPF spine for chapter order
4. Filter out non-chapter files (nav, toc, cover, etc.)
5. Clean HTML → plain text for each chapter → `output_dir/chapter_NN.txt`
6. Generate `toc.txt` from chapter titles
7. Clean up `_epub_extracted/` directory

## Error Handling

| Error | Solution |
|-------|----------|
| EPUB extraction fails | Check if file is corrupted or not a valid EPUB |
| No chapters found | Look for alternative content structure (OPS vs OEBPS) |
| Parsing fails | Try alternative HTML parsing methods |

## Notes

- O'Reilly books typically have consistent structure
- Some books have appendices, references, or indexes — these are filtered out by default
- The extraction script uses only Python standard library (zipfile, html.parser, xml.etree)
