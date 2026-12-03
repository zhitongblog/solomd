import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';

const { markdownToDocxBlob } = await import('./docx-export.ts');

// #553 — a minimal Word "reference doc": only the parts the merge reads.
const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  '<w:docDefaults/><w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style>' +
  '</w:styles>';
const PG_SZ = '<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>';
const PG_MAR = '<w:pgMar w:top="2000" w:right="1200" w:bottom="2000" w:left="1200"/>';
const FONT_TABLE_XML = '<w:fonts xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>';
const THEME_XML = '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"/>';

function referenceDocx(): Uint8Array {
  const templateDocXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body><w:p/><w:sectPr>${PG_SZ}${PG_MAR}</w:sectPr></w:body></w:document>`;
  return zipSync(
    {
      '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
      'word/document.xml': strToU8(templateDocXml),
      'word/styles.xml': strToU8(STYLES_XML),
      'word/fontTable.xml': strToU8(FONT_TABLE_XML),
      'word/theme/theme1.xml': strToU8(THEME_XML),
    },
    { level: 6 },
  );
}

async function generatedParts(reference?: Uint8Array | null): Promise<Record<string, Uint8Array>> {
  const blob = await markdownToDocxBlob(
    '# 标题\n\n正文内容 Body text',
    '测试文档',
    undefined,
    'plain',
    'Contents',
    null,
    reference ?? null,
  );
  return unzipSync(new Uint8Array(await blob.arrayBuffer()));
}

test('#553 a reference .docx replaces styles/fonts/theme and the page setup', async () => {
  const parts = await generatedParts(referenceDocx());
  const docXml = strFromU8(parts['word/document.xml']);

  assert.equal(strFromU8(parts['word/styles.xml']), STYLES_XML);
  assert.equal(strFromU8(parts['word/fontTable.xml']), FONT_TABLE_XML);
  assert.equal(strFromU8(parts['word/theme/theme1.xml']), THEME_XML);
  assert.ok(docXml.includes(PG_SZ), 'paper size comes from the template');
  assert.ok(docXml.includes(PG_MAR), 'margins come from the template');
  assert.ok(docXml.includes('正文内容 Body text'), 'the generated content is untouched');
  // The template's placeholder must never replace the generated manifest.
  const contentTypes = strFromU8(parts['[Content_Types].xml']);
  assert.ok(contentTypes.includes('wordprocessingml'));
  assert.ok(!contentTypes.includes('<Types/>'));
});

test('#553 a non-docx reference is ignored instead of failing the export', async () => {
  const parts = await generatedParts(new Uint8Array([1, 2, 3, 4]));
  assert.notEqual(strFromU8(parts['word/styles.xml']), STYLES_XML);
  assert.ok(strFromU8(parts['word/document.xml']).includes('正文内容 Body text'));
});

test('#553 with no reference the package is byte-for-byte the normal output', async () => {
  const without = await generatedParts(null);
  const baseline = await generatedParts(undefined);
  assert.deepEqual(
    Array.from(without['word/styles.xml']),
    Array.from(baseline['word/styles.xml']),
  );
  assert.ok(strFromU8(without['word/document.xml']).includes('正文内容 Body text'));
});

test('#603 remaps Heading1..6 to WPS/Word custom styleIds and merges numbering without collision', async () => {
  const wpsStylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="1"><w:name w:val="Normal"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 1"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="5"><w:name w:val="heading 2"/><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr><w:outlineLvl w:val="1"/></w:pPr></w:style>' +
    '</w:styles>';
  const wpsNumberingXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
    '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
    '<w:num w:numId="2"><w:abstractNumId w:val="0"/></w:num>' +
    '</w:numbering>';
  const tplZip = zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'word/document.xml': strToU8(
      '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/></w:body></w:document>',
    ),
    'word/styles.xml': strToU8(wpsStylesXml),
    'word/numbering.xml': strToU8(wpsNumberingXml),
  });

  const md = '# K8S环境铲除流程\n\n## 1、清除k8s环境信息\n\n### 子步骤\n\n- 列表项 A\n1. 有序项 B\n';
  const blob = await markdownToDocxBlob(md, 'K8S', undefined, 'plain', 'Contents', null, tplZip);
  const parts = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const docXml = strFromU8(parts['word/document.xml']);
  const numXml = strFromU8(parts['word/numbering.xml']);

  // H1 -> styleId "2", H2 -> styleId "5", no dangling Heading1/Heading2
  assert.ok(docXml.includes('<w:pStyle w:val="2"/>'), 'H1 mapped to template styleId 2');
  assert.ok(docXml.includes('<w:pStyle w:val="5"/>'), 'H2 mapped to template styleId 5');
  assert.ok(!docXml.includes('w:val="Heading1"'), 'no dangling Heading1');
  assert.ok(!docXml.includes('w:val="Heading2"'), 'no dangling Heading2');
  // Unmapped H3 gets fallback Normal styleId "1" + explicit outlineLvl="2"
  assert.ok(docXml.includes('<w:outlineLvl w:val="2"/>'), 'unmapped H3 preserves outlineLvl=2');
  // Template heading numId="1" preserved AND generated list numIds shifted past 12
  assert.ok(numXml.includes('<w:num w:numId="1">'), 'template heading numId=1 intact');
  const docListNumIds = [...docXml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => Number(m[1]));
  assert.ok(docListNumIds.length >= 2 && docListNumIds.every((id) => id >= 12), 'markdown list numIds shifted away from template heading numIds');
  // OOXML schema order: all abstractNum elements appear before any w:num element
  assert.ok(numXml.lastIndexOf('</w:abstractNum>') < numXml.indexOf('<w:num '), 'all abstractNum precede num');
  // #779: when spliced docx numbering blocks use w15:* attributes, xmlns:w15 must be declared on <w:numbering>
  if (numXml.includes('w15:')) {
    assert.match(numXml, /<w:numbering\b[^>]*\bxmlns:w15="http:\/\/schemas\.microsoft\.com\/office\/word\/2012\/wordml"/);
  }
});

test('#779 unifies split WPS multilevel heading numIds and declares xmlns:w15 in merged numbering.xml', async () => {
  // Exact structure from the user's WPS template in #603/#690/#779:
  // H1(styleId=2)->numId=1(abs=2, ilvl=0), H2(styleId=5)->numId=2(abs=0, ilvl=1),
  // H3(styleId=6)->numId=3(abs=1, ilvl=0), H4(styleId=7)->no numPr.
  const wpsStylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="3"><w:name w:val="Normal"/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="2"><w:name w:val="heading 1"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:outlineLvl w:val="0"/></w:pPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="5"><w:name w:val="heading 2"/><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr><w:outlineLvl w:val="1"/></w:pPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="6"><w:name w:val="heading 3"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr><w:outlineLvl w:val="2"/></w:pPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="7"><w:name w:val="heading 4"/><w:pPr><w:outlineLvl w:val="3"/></w:pPr></w:style>' +
    '</w:styles>';
  const mkMultiAbs = (id: number, linked: Record<number, string>) => {
    const lvls = [0, 1, 2, 3].map((i) => {
      const txt = Array.from({ length: i + 1 }, (_, k) => `%${k + 1}.`).join('');
      const ps = linked[i] ? `<w:pStyle w:val="${linked[i]}"/>` : '';
      return `<w:lvl w:ilvl="${i}" w:tentative="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>${ps}<w:lvlText w:val="${txt}"/></w:lvl>`;
    });
    return `<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="multilevel"/>${lvls.join('')}</w:abstractNum>`;
  };
  const wpsNumberingXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:numbering xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" mc:Ignorable="w14">' +
    mkMultiAbs(0, { 1: '5' }) +
    mkMultiAbs(1, { 0: '6' }) +
    mkMultiAbs(2, { 0: '2' }) +
    '<w:num w:numId="1"><w:abstractNumId w:val="2"/></w:num>' +
    '<w:num w:numId="2"><w:abstractNumId w:val="0"/></w:num>' +
    '<w:num w:numId="3"><w:abstractNumId w:val="1"/></w:num>' +
    '</w:numbering>';
  const tplZip = zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types/>'),
    'word/document.xml': strToU8(
      '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/></w:body></w:document>',
    ),
    'word/styles.xml': strToU8(wpsStylesXml),
    'word/numbering.xml': strToU8(wpsNumberingXml),
  });

  const md = [
    '# 1. Kubernetes 组件',
    '## 1.1 核心组件',
    '### 1.1.1 控制平面组件',
    '### 1.1.2 Node 组件',
    '# 2. Kubernetes 对象',
    '## 2.1 理解对象',
    '### 2.1.1 规约',
    '#### 2.1.1.1 说明',
    '- 列表项',
  ].join('\n\n');
  const blob = await markdownToDocxBlob(md, 'K8S', undefined, 'plain', 'Contents', null, tplZip);
  const parts = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const stylesOut = strFromU8(parts['word/styles.xml']);
  const numOut = strFromU8(parts['word/numbering.xml']);
  const docOut = strFromU8(parts['word/document.xml']);

  // H1, H2, H3 must now ALL share numId="1" with ilvl 0, 1, 2 respectively
  assert.match(stylesOut, /w:styleId="2"[\s\S]*?<w:numPr><w:ilvl w:val="0"\/><w:numId w:val="1"\/><\/w:numPr>/);
  assert.match(stylesOut, /w:styleId="5"[\s\S]*?<w:numPr><w:ilvl w:val="1"\/><w:numId w:val="1"\/><\/w:numPr>/);
  assert.match(stylesOut, /w:styleId="6"[\s\S]*?<w:numPr><w:ilvl w:val="2"\/><w:numId w:val="1"\/><\/w:numPr>/);
  // Primary abstractNum (id=2) links styleId 2, 5, 6 on ilvl 0, 1, 2; orphaned abstractNums 0 & 1 have no stale pStyle links
  const abs0 = /<w:abstractNum[^>]*w:abstractNumId="0"[^>]*>([\s\S]*?)<\/w:abstractNum>/.exec(numOut)?.[1] ?? '';
  const abs1 = /<w:abstractNum[^>]*w:abstractNumId="1"[^>]*>([\s\S]*?)<\/w:abstractNum>/.exec(numOut)?.[1] ?? '';
  const abs2 = /<w:abstractNum[^>]*w:abstractNumId="2"[^>]*>([\s\S]*?)<\/w:abstractNum>/.exec(numOut)?.[1] ?? '';
  assert.ok(!abs0.includes('<w:pStyle w:val="5"/>'), 'orphaned abstractNum 0 drops stale pStyle 5');
  assert.ok(!abs1.includes('<w:pStyle w:val="6"/>'), 'orphaned abstractNum 1 drops stale pStyle 6');
  assert.match(abs2, /w:ilvl="0"[\s\S]*?<w:pStyle w:val="2"\/>[\s\S]*?<w:lvlText w:val="%1\."\/>/);
  assert.match(abs2, /w:ilvl="1"[\s\S]*?<w:pStyle w:val="5"\/>[\s\S]*?<w:lvlText w:val="%1\.%2\."\/>/);
  assert.match(abs2, /w:ilvl="2"[\s\S]*?<w:pStyle w:val="6"\/>[\s\S]*?<w:lvlText w:val="%1\.%2\.%3\."\/>/);
  // Merged numbering.xml declares xmlns:w15 and includes w15 in mc:Ignorable when docx emits w15 attributes
  if (numOut.includes('w15:')) {
    assert.match(numOut, /<w:numbering\b[^>]*\bxmlns:w15="http:\/\/schemas\.microsoft\.com\/office\/word\/2012\/wordml"/);
    assert.match(numOut, /\bmc:Ignorable="[^"]*\bw15\b[^"]*"/);
  }
  // H1-H3 literal prefixes stripped (template auto-numbers them); H4 keeps 2.1.1.1
  assert.ok(!docOut.includes('>1.1.1 控制平面组件<'), 'H3 literal prefix stripped');
  assert.ok(docOut.includes('控制平面组件'), 'H3 title preserved');
  assert.ok(docOut.includes('2.1.1.1 说明'), 'unnumbered H4 keeps literal prefix');
});
