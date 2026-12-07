#!/usr/bin/env python3
"""
Extract and clean EPUB content for outline generation.

Usage:
  python extract_epub.py <epub_file> --output-dir <dir> [--book-name <name>]

Outputs cleaned per-chapter text files to <output_dir>/chapter_NN.txt
Chapter order is determined by:
  1. OPF spine (primary)
  2. NCX navMap (fallback for non-standard EPUBs like The Economist)
  3. Filename pattern (last resort)
"""

import sys
import zipfile
import re
import argparse
from pathlib import Path
from html.parser import HTMLParser
import xml.etree.ElementTree as ET


class HTMLCleaner(HTMLParser):
    """Extract text content from HTML, removing all markup."""
    def __init__(self):
        super().__init__()
        self.text = []
        self.current_tag = None
        self._skip = False

    def handle_starttag(self, tag, attrs):
        self.current_tag = tag
        if tag in ('script', 'style'):
            self._skip = True

    def handle_endtag(self, tag):
        if tag in ('script', 'style'):
            self._skip = False

    def handle_data(self, data):
        if not self._skip:
            cleaned = data.strip()
            if cleaned:
                self.text.append(cleaned)

    def get_text(self):
        return '\n'.join(self.text)


def extract_epub(epub_path, extract_dir):
    """Extract EPUB ZIP to extract_dir."""
    extract_dir.mkdir(parents=True, exist_ok=True)
    print(f"Extracting {epub_path.name} ...")
    with zipfile.ZipFile(epub_path, 'r') as zf:
        zf.extractall(extract_dir)
    return extract_dir


def find_opf_path(extract_dir):
    """Locate the OPF file via META-INF/container.xml, or search as fallback."""
    container = extract_dir / 'META-INF' / 'container.xml'
    if container.exists():
        try:
            tree = ET.parse(container)
            ns = {'cn': 'urn:oasis:names:tc:opendocument:xmlns:container'}
            rootfile = tree.find('.//cn:rootfile', ns)
            if rootfile is not None:
                return extract_dir / rootfile.attrib['full-path']
        except ET.ParseError:
            pass
    # Fallback: find any .opf file
    opf_files = list(extract_dir.rglob('*.opf'))
    return opf_files[0] if opf_files else None


# Patterns for files to exclude from chapter lists (nav, toc, cover pages etc.)
NAV_EXCLUDE = re.compile(
    r'(nav|toc|cover|copyright|titlepage|colophon|about|index|foreword'
    r'|preface|appendix|glossary|bibliography|acknowledgement)',
    re.IGNORECASE
)


def get_chapters_from_opf(opf_path):
    """
    Return ordered list of absolute paths to chapter HTML/XHTML files
    by reading the OPF manifest + spine.
    Only includes files that look like chapters (not nav, toc, cover, etc.).
    """
    opf_dir = opf_path.parent
    try:
        tree = ET.parse(opf_path)
    except ET.ParseError as e:
        print(f"Warning: could not parse OPF: {e}")
        return []

    root = tree.getroot()
    # OPF namespace varies; strip it for robust matching
    ns_match = re.match(r'\{([^}]+)\}', root.tag)
    ns = {'opf': ns_match.group(1)} if ns_match else {}

    # Build id → href map from manifest
    id_to_href = {}
    for item in root.findall('.//{%s}item' % (ns.get('opf', '') or '')):
        item_id = item.get('id', '')
        href = item.get('href', '')
        media_type = item.get('media-type', '')
        if media_type in ('application/xhtml+xml', 'text/html') and href:
            id_to_href[item_id] = opf_dir / href

    # Walk spine for ordered idref list
    ordered = []
    for itemref in root.findall('.//{%s}itemref' % (ns.get('opf', '') or '')):
        idref = itemref.get('idref', '')
        if idref in id_to_href:
            ordered.append(id_to_href[idref])

    # Filter out obvious non-chapter files
    chapters = [p for p in ordered if not NAV_EXCLUDE.search(p.stem)]

    return chapters


def get_chapters_from_ncx(ncx_path, opf_dir):
    """
    Parse toc.ncx navMap as fallback when OPF spine is empty or yields too few chapters.

    Returns (chapters, sections) where:
    - chapters: flat list of (title, Path) for article-level content, deduplicated
    - sections: list of (section_title, [(title, Path)]) for hierarchical TOC,
                or None if the NCX structure is flat (all top-level navPoints are leaves)

    Deduplication: some EPUBs (e.g. The Economist) have section navPoints whose
    <content src> duplicates their first child's src. We use a seen-set on resolved
    paths so each file appears only once, in reading order.

    Note: NAV_EXCLUDE is intentionally NOT applied here — the NCX is an authoritative
    navigation structure and article files may have stems containing "index" etc.
    """
    NCX_NS = 'http://www.daisy.org/z3986/2005/ncx/'

    try:
        tree = ET.parse(ncx_path)
    except ET.ParseError as e:
        print(f"Warning: could not parse NCX: {e}")
        return [], None

    root = tree.getroot()
    nav_map = root.find(f'{{{NCX_NS}}}navMap')
    if nav_map is None:
        return [], None

    def get_label_text(navpoint):
        label = navpoint.find(f'{{{NCX_NS}}}navLabel/{{{NCX_NS}}}text')
        return label.text.strip() if label is not None and label.text else ''

    def get_content_src(navpoint):
        content = navpoint.find(f'{{{NCX_NS}}}content')
        if content is None:
            return ''
        src = content.get('src', '')
        return src.split('#')[0]  # strip fragment identifier

    def resolve(src):
        return (opf_dir / src).resolve()

    seen = set()
    chapters = []   # flat: (title, Path)
    sections = []   # hierarchical: (section_title, [(title, Path)])
    has_hierarchy = False

    for top_navpoint in nav_map.findall(f'{{{NCX_NS}}}navPoint'):
        section_title = get_label_text(top_navpoint)
        children = top_navpoint.findall(f'{{{NCX_NS}}}navPoint')

        if children:
            has_hierarchy = True
            section_articles = []
            for child in children:
                child_title = get_label_text(child)
                child_src = get_content_src(child)
                if not child_src:
                    continue
                child_path = resolve(child_src)
                if child_path not in seen:
                    seen.add(child_path)
                    chapters.append((child_title, child_path))
                    section_articles.append((child_title, child_path))
            if section_articles:
                sections.append((section_title, section_articles))
        else:
            # Leaf navPoint — treat as article
            src = get_content_src(top_navpoint)
            if not src:
                continue
            path = resolve(src)
            if path not in seen:
                seen.add(path)
                chapters.append((section_title, path))
                # Accumulate leaves as single-item sections for potential flat TOC use
                sections.append((section_title, [(section_title, path)]))

    return chapters, (sections if has_hierarchy and sections else None)


def fallback_find_chapters(content_dir):
    """
    Filename-pattern fallback when OPF/NCX parsing fails or yields too few chapters.

    Applies NAV_EXCLUDE filter after each glob so that patterns like *.xhtml don't
    stop early when only a titlepage.xhtml matches.
    """
    for pattern in ('*ch*.xhtml', '*ch*.html', '*.xhtml', '*.html'):
        files = sorted(content_dir.glob(pattern))
        filtered = [f for f in files if not NAV_EXCLUDE.search(f.stem)]
        if filtered:
            return filtered
    return []


def find_content_dir(extract_dir):
    for name in ('OEBPS', 'OPS', 'content'):
        d = extract_dir / name
        if d.exists():
            return d
    return extract_dir


def extract_chapter_structure(html_content):
    """Return list of (level, heading_text) tuples."""
    headings = []
    for m in re.finditer(r'<h([1-6])[^>]*>(.*?)</h\1>', html_content, re.DOTALL | re.IGNORECASE):
        level = int(m.group(1))
        text = re.sub(r'<[^>]+>', '', m.group(2)).strip()
        if text:
            headings.append((level, text))
    return headings


def clean_html(html_content):
    cleaner = HTMLCleaner()
    cleaner.feed(html_content)
    return cleaner.get_text()


def process_chapter(chapter_file, output_file):
    """Clean and write a single chapter to output_file. Returns (success, title)."""
    try:
        html_content = chapter_file.read_text(encoding='utf-8', errors='replace')
        headings = extract_chapter_structure(html_content)
        clean_text = clean_html(html_content)

        output_file.parent.mkdir(parents=True, exist_ok=True)
        with output_file.open('w', encoding='utf-8') as f:
            f.write("# Structure\n\n")
            for level, heading in headings:
                indent = '  ' * (level - 1)
                f.write(f"{indent}- {heading}\n")
            f.write("\n# Content\n\n")
            f.write(clean_text)  # Full text, no truncation

        # Return the first top-level heading as chapter title
        title = next((h for lvl, h in headings if lvl <= 2), chapter_file.stem)
        return True, title
    except Exception as e:
        print(f"Error processing {chapter_file}: {e}")
        return False, None


def write_toc_flat(toc_file, book_name, toc_entries):
    """Write flat TOC: numbered list of chapter titles."""
    with toc_file.open('w', encoding='utf-8') as f:
        f.write(f"# {book_name} - Table of Contents\n\n")
        for num, title in toc_entries:
            f.write(f"{num:02d}. {title}\n")


def write_toc_hierarchical(toc_file, book_name, sections):
    """Write hierarchical TOC using section structure from NCX."""
    with toc_file.open('w', encoding='utf-8') as f:
        f.write(f"# {book_name} - Table of Contents\n\n")
        counter = 0
        for section_title, articles in sections:
            f.write(f"\n## {section_title}\n")
            for title, _path in articles:
                counter += 1
                f.write(f"{counter:02d}. {title}\n")


def main():
    parser = argparse.ArgumentParser(description='Extract EPUB chapters to cleaned text files.')
    parser.add_argument('epub_file', help='Path to the EPUB file')
    parser.add_argument('--output-dir', required=True, help='Directory to write processed files')
    parser.add_argument('--book-name', help='Book name (derived from filename if omitted)')
    args = parser.parse_args()

    epub_path = Path(args.epub_file)
    if not epub_path.exists():
        print(f"Error: {epub_path} not found")
        sys.exit(1)

    book_name = args.book_name or epub_path.stem
    output_dir = Path(args.output_dir)
    extract_dir = output_dir / '_epub_extracted'

    extract_epub(epub_path, extract_dir)

    # Determine chapter order: OPF spine → NCX navMap → filename fallback
    opf_path = find_opf_path(extract_dir)
    chapters = []        # list of (title_or_None, Path)
    ncx_sections = None  # hierarchical structure for TOC (only set when source is NCX)

    if opf_path:
        print(f"OPF found: {opf_path.relative_to(extract_dir)}")
        opf_chapters = get_chapters_from_opf(opf_path)
        if len(opf_chapters) >= 2:
            chapters = [(None, p) for p in opf_chapters]
            print(f"Chapter order from OPF spine: {len(chapters)} chapters")
        else:
            print(f"OPF spine yielded {len(opf_chapters)} chapter(s), trying NCX...")
            # Try NCX in the same directory as the OPF
            ncx_candidates = sorted((opf_path.parent).glob('*.ncx'))
            if ncx_candidates:
                ncx_path = ncx_candidates[0]
                print(f"NCX found: {ncx_path.relative_to(extract_dir)}")
                ncx_chapters, ncx_sections = get_chapters_from_ncx(ncx_path, opf_path.parent)
                if len(ncx_chapters) >= 2:
                    chapters = ncx_chapters
                    print(f"Chapter order from NCX: {len(chapters)} chapters")
                else:
                    print(f"NCX yielded {len(ncx_chapters)} chapter(s), trying filename fallback...")
            else:
                print("No NCX found, trying filename fallback...")
    else:
        print("No OPF found, trying filename fallback...")

    if len(chapters) < 2:
        content_dir = find_content_dir(extract_dir)
        fallback_chapters = fallback_find_chapters(content_dir)
        if fallback_chapters:
            chapters = [(None, p) for p in fallback_chapters]
            print(f"Fallback: found {len(chapters)} chapters by filename pattern in {content_dir}")

    if len(chapters) < 2:
        print(
            f"ERROR: Only {len(chapters)} chapter(s) found. "
            "EPUB structure may not be supported. Please report this."
        )
        sys.exit(1)

    # Process each chapter and collect TOC entries
    successful = 0
    toc_entries = []
    for i, (ncx_title, chapter_file) in enumerate(chapters, 1):
        output_file = output_dir / f"chapter_{i:02d}.txt"
        ok, extracted_title = process_chapter(chapter_file, output_file)
        title = ncx_title if ncx_title else (extracted_title or chapter_file.stem)
        if ok:
            print(f"  [{i:02d}] {chapter_file.name} -> {output_file.name}")
            toc_entries.append((i, title))
            successful += 1
        else:
            print(f"  [{i:02d}] FAILED: {chapter_file.name}")
            toc_entries.append((i, f"(FAILED) {chapter_file.name}"))

    # Write TOC file
    toc_file = output_dir / 'toc.txt'
    if ncx_sections is not None:
        write_toc_hierarchical(toc_file, book_name, ncx_sections)
        print(f"\nTOC written (hierarchical from NCX): {toc_file}")
    else:
        write_toc_flat(toc_file, book_name, toc_entries)
        print(f"\nTOC written: {toc_file}")

    # Clean up extracted EPUB files
    import shutil
    shutil.rmtree(extract_dir, ignore_errors=True)
    print(f"Cleaned up: {extract_dir}")

    print(f"\nBook name : {book_name}")
    print(f"Processed : {successful}/{len(chapters)} chapters")
    print(f"Output dir: {output_dir}")


if __name__ == '__main__':
    main()
