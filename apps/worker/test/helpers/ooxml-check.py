"""Reads a .zip or .pptx with Python's own zipfile and XML parser, and prints
what the export tests check, as JSON. An independent reader: it shares no
code with lib/zip.ts or lib/pptx.ts.

  python3 -I ooxml-check.py <file>
"""
import json
import posixpath
import sys
import zipfile
import xml.etree.ElementTree as ET

NS = {
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
    "ct": "http://schemas.openxmlformats.org/package/2006/content-types",
}


def main(path):
    out = {"ok": True, "errors": []}
    with zipfile.ZipFile(path) as z:
        bad = z.testzip()
        if bad is not None:
            out["errors"].append("bad crc: " + bad)
        names = z.namelist()
        out["names"] = names
        out["first"] = names[0] if names else None
        out["sizes"] = {i.filename: i.file_size for i in z.infolist()}
        out["methods"] = sorted({i.compress_type for i in z.infolist()})
        if "[Content_Types].xml" not in names:
            print(json.dumps(out))
            return
        xml = {}
        for n in names:
            if n.endswith(".xml") or n.endswith(".rels"):
                try:
                    xml[n] = ET.fromstring(z.read(n))
                except ET.ParseError as e:
                    out["errors"].append("xml %s: %s" % (n, e))
        ct = xml.get("[Content_Types].xml")
        overrides = {o.get("PartName").lstrip("/") for o in ct.findall("ct:Override", NS)}
        defaults = {d.get("Extension") for d in ct.findall("ct:Default", NS)}
        for n in names:
            if n.endswith("/") or n == "[Content_Types].xml":
                continue
            ext = n.rsplit(".", 1)[-1]
            if n not in overrides and ext not in defaults:
                out["errors"].append("no content type: " + n)
        for o in overrides:
            if o not in names:
                out["errors"].append("override for a missing part: " + o)
        # Every relationship points at a part that exists.
        for n, root in xml.items():
            if not n.endswith(".rels"):
                continue
            base = posixpath.dirname(posixpath.dirname(n))
            for r in root.findall("rel:Relationship", NS):
                if r.get("TargetMode") == "External":
                    continue
                target = posixpath.normpath(posixpath.join(base, r.get("Target")))
                if target not in names:
                    out["errors"].append("%s -> missing %s" % (n, target))
        pres = xml.get("ppt/presentation.xml")
        if pres is not None:
            out["slide_ids"] = len(pres.findall("p:sldIdLst/p:sldId", NS))
            sz = pres.find("p:sldSz", NS)
            out["slide_size"] = [int(sz.get("cx")), int(sz.get("cy"))]
            out["notes_master"] = pres.find("p:notesMasterIdLst", NS) is not None
        slides = []
        i = 1
        while "ppt/slides/slide%d.xml" % i in xml:
            s = xml["ppt/slides/slide%d.xml" % i]
            texts = ["".join(t.text or "" for t in sp.iter("{%s}t" % NS["a"])) for sp in s.iter("{%s}sp" % NS["p"])]
            slides.append({
                "pictures": len(list(s.iter("{%s}pic" % NS["p"]))),
                "texts": texts,
                "bold": [r.get("b") for r in s.iter("{%s}rPr" % NS["a"])],
                "bullets": len(list(s.iter("{%s}buChar" % NS["a"]))) + len(list(s.iter("{%s}buAutoNum" % NS["a"]))),
                "bg": [c.get("val") for c in s.findall("p:cSld/p:bg/p:bgPr/a:solidFill/a:srgbClr", NS)],
                "links": [r.get("Target") for r in xml.get("ppt/slides/_rels/slide%d.xml.rels" % i, ET.Element("x")).findall("rel:Relationship", NS) if r.get("TargetMode") == "External"],
            })
            i += 1
        out["slides"] = slides
        notes = {}
        for n, root in xml.items():
            if n.startswith("ppt/notesSlides/notesSlide") and n.endswith(".xml"):
                notes[n] = "\n".join("".join(t.text or "" for t in p.iter("{%s}t" % NS["a"])) for p in root.iter("{%s}p" % NS["a"]))
        out["notes"] = notes
    out["ok"] = not out["errors"]
    print(json.dumps(out))


main(sys.argv[1])
