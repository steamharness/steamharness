// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { documentCover } from '../web/ui/draft-document';

it('extracts bounded, inert excerpts from Word, PowerPoint and Excel content', () => {
  const bytes = zipSync({
    'word/document.xml': strToU8('<w:document xmlns:w="urn:word"><w:p><w:t>First</w:t><w:t> paragraph</w:t></w:p></w:document>'),
    'ppt/slides/slide1.xml': strToU8('<a:p xmlns:a="urn:slide"><a:t>Title &amp; details</a:t></a:p>'),
    'ppt/slides/slide2.xml': strToU8('<p><t>Next slide</t></p>'),
    'xl/worksheets/sheet1.xml': strToU8('<sheetData><row><c r="A1" t="s"><v>0</v></c><c r="C1"><f>SECRET</f><v>42</v></c></row></sheetData>'),
    'xl/sharedStrings.xml': strToU8('<sst><si><t>Balance</t></si></sst>'),
  });
  expect(documentCover('Example.DOCX', bytes)?.textContent).toBe('First paragraph');
  expect(documentCover('example.pptx', bytes)?.textContent).toBe('Title & details');
  const sheet = documentCover('book.xlsx', bytes)!;
  expect(Array.from(sheet.querySelectorAll('td'), td => td.textContent)).toEqual(['Balance', '', '42']);
  expect(sheet.textContent).not.toContain('SECRET');
});

it('rejects oversized or unsafe document fragments and does not execute Markdown markup', () => {
  for (const xml of ['<!DOCTYPE x><p><t>hidden</t></p>', '<p><t>' + 'a'.repeat(1024 * 1024) + '</t></p>']) {
    expect(documentCover('file.docx', zipSync({ 'word/document.xml': strToU8(xml) }))).toBeUndefined();
  }
  const note = documentCover('file.md', strToU8('# Heading\n<img src=x onerror=alert(1)>'))!;
  expect(note.querySelector('strong')?.textContent).toBe('Heading'); expect(note.querySelector('img')).toBeNull();
  expect(documentCover('file.txt', strToU8('binary\0data'))).toBeUndefined();
});
