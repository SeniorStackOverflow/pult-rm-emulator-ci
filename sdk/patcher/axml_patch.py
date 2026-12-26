#!/usr/bin/env python3
"""
Pure-Python Android binary XML (AXML) parser, editor, and serializer.

Preserves EVERY unknown/future element and attribute (e.g. Android 17 / API 37
<memory-budget android:maxMb="..." android:state="..."/>) byte-accurately without
invoking apktool or aapt2.
"""

from __future__ import annotations

import struct
from dataclasses import dataclass, field
from typing import Any

RES_XML_TYPE = 0x0003
RES_STRING_POOL_TYPE = 0x0001
RES_XML_START_NAMESPACE_TYPE = 0x0100
RES_XML_END_NAMESPACE_TYPE = 0x0101
RES_XML_START_ELEMENT_TYPE = 0x0102
RES_XML_END_ELEMENT_TYPE = 0x0103
RES_XML_CDATA_TYPE = 0x0104
RES_XML_RESOURCE_MAP_TYPE = 0x0180

NO_INDEX = 0xFFFFFFFF

UTF8_FLAG = 0x0100

TYPE_NULL = 0x00
TYPE_REFERENCE = 0x01
TYPE_STRING = 0x03
TYPE_INT_DEC = 0x10
TYPE_INT_HEX = 0x11
TYPE_INT_BOOLEAN = 0x12

ANDROID_NS = "http://schemas.android.com/apk/res/android"

# Official Android framework android: attribute resource IDs (stable across all API levels)
ATTR_RES_IDS: dict[str, int] = {
    "label": 0x01010001,
    "name": 0x01010003,
    "permission": 0x01010006,
    "exported": 0x01010010,
    "multiprocess": 0x01010013,
    "authorities": 0x01010018,
    "value": 0x01010024,
    "resource": 0x01010025,
    "minSdkVersion": 0x0101020C,
    "targetSdkVersion": 0x01010270,
    "accessibilityEventTypes": 0x01010380,
    "accessibilityFeedbackType": 0x01010382,
    "notificationTimeout": 0x01010383,
    "accessibilityFlags": 0x01010384,
    "canRetrieveWindowContent": 0x01010385,
    "usesCleartextTraffic": 0x010104EC,
    "canPerformGestures": 0x0101050D,
    "networkSecurityConfig": 0x01010527,
    "isSplitRequired": 0x01010591,
    "foregroundServiceType": 0x01010599,
    "canTakeScreenshot": 0x0101060F,
    "requiredSplitTypes": 0x0101064E,
    "splitTypes": 0x0101064F,
}

# foregroundServiceType bitmask flag for dataSync
FGS_TYPE_DATA_SYNC = 0x00000001


def _decode_utf8_len(data: bytes, pos: int) -> tuple[int, int]:
    first = data[pos]
    pos += 1
    if first & 0x80:
        second = data[pos]
        pos += 1
        return ((first & 0x7F) << 8) | second, pos
    return first, pos


def _decode_utf16_len(data: bytes, pos: int) -> tuple[int, int]:
    first = struct.unpack_from("<H", data, pos)[0]
    pos += 2
    if first & 0x8000:
        second = struct.unpack_from("<H", data, pos)[0]
        pos += 2
        return ((first & 0x7FFF) << 16) | second, pos
    return first, pos


def _parse_string_pool(data: bytes, offset: int) -> list[str]:
    chunk_type, header_size, chunk_size, string_count, style_count, flags, strings_start, _styles_start = (
        struct.unpack_from("<HHIIIIII", data, offset)
    )
    if chunk_type != RES_STRING_POOL_TYPE:
        raise ValueError(f"expected RES_STRING_POOL_TYPE, got {hex(chunk_type)}")
    offsets = struct.unpack_from(f"<{string_count}I", data, offset + header_size)
    is_utf8 = bool(flags & UTF8_FLAG)
    base = offset + strings_start
    strings: list[str] = []
    for rel in offsets:
        pos = base + rel
        if is_utf8:
            _u16_len, pos = _decode_utf8_len(data, pos)
            byte_len, pos = _decode_utf8_len(data, pos)
            strings.append(data[pos : pos + byte_len].decode("utf-8", errors="surrogatepass"))
        else:
            u16_len, pos = _decode_utf16_len(data, pos)
            strings.append(data[pos : pos + u16_len * 2].decode("utf-16-le", errors="surrogatepass"))
    return strings


def _encode_utf16_pool(strings: list[str]) -> bytes:
    """Serialize strings into a 4-byte-aligned UTF-16LE ResStringPool chunk."""
    header_size = 28
    offsets: list[int] = []
    blob = bytearray()
    for s in strings:
        offsets.append(len(blob))
        enc = s.encode("utf-16-le", errors="surrogatepass")
        u16_len = len(enc) // 2
        if u16_len >= 0x8000:
            hi = 0x8000 | ((u16_len >> 16) & 0x7FFF)
            lo = u16_len & 0xFFFF
            blob.extend(struct.pack("<HH", hi, lo))
        else:
            blob.extend(struct.pack("<H", u16_len))
        blob.extend(enc)
        blob.extend(b"\x00\x00")
    pad = (-len(blob)) % 4
    if pad:
        blob.extend(b"\x00" * pad)

    strings_start = header_size + 4 * len(strings)
    total_size = strings_start + len(blob)
    out = bytearray()
    out.extend(
        struct.pack(
            "<HHIIIIII",
            RES_STRING_POOL_TYPE,
            header_size,
            total_size,
            len(strings),
            0,  # styleCount
            0,  # flags (UTF-16LE)
            strings_start,
            0,  # stylesStart
        )
    )
    if offsets:
        out.extend(struct.pack(f"<{len(offsets)}I", *offsets))
    out.extend(blob)
    return bytes(out)


@dataclass
class AxmlAttr:
    ns: str | None
    name: str
    res_id: int
    raw_value: str | None
    value_type: int
    value_data: int
    string_value: str | None = None  # used when value_type == TYPE_STRING


@dataclass
class AxmlEvent:
    kind: int
    line_number: int = 1
    comment: str | None = None
    # Namespace
    prefix: str | None = None
    uri: str | None = None
    # Element
    ns: str | None = None
    name: str | None = None
    attrs: list[AxmlAttr] = field(default_factory=list)
    id_index: int = 0
    class_index: int = 0
    style_index: int = 0
    # CData
    cdata_text: str | None = None
    cdata_type: int = TYPE_NULL
    cdata_data: int = 0
    # Unknown passthrough
    raw_chunk: bytes | None = None


class AxmlDocument:
    def __init__(self, events: list[AxmlEvent], known_res_ids: dict[str, int] | None = None) -> None:
        self.events = events
        self.known_res_ids: dict[str, int] = dict(known_res_ids or {})

    @classmethod
    def parse(cls, data: bytes) -> "AxmlDocument":
        if len(data) < 8:
            raise ValueError("AXML buffer too short")
        root_type, root_hdr, root_size = struct.unpack_from("<HHI", data, 0)
        if root_type != RES_XML_TYPE:
            raise ValueError(f"Not a binary AXML file (type={hex(root_type)})")
        end = min(len(data), root_size)
        pos = root_hdr
        strings: list[str] = []
        res_map: list[int] = []
        events: list[AxmlEvent] = []
        known_res_ids: dict[str, int] = {}

        def s_at(idx: int) -> str | None:
            if idx == NO_INDEX or idx < 0 or idx >= len(strings):
                return None
            return strings[idx]

        while pos + 8 <= end:
            ctype, chdr, csize = struct.unpack_from("<HHI", data, pos)
            if csize < 8 or pos + csize > len(data):
                break
            if ctype == RES_STRING_POOL_TYPE:
                strings = _parse_string_pool(data, pos)
            elif ctype == RES_XML_RESOURCE_MAP_TYPE:
                count = (csize - chdr) // 4
                if count > 0:
                    res_map = list(struct.unpack_from(f"<{count}I", data, pos + chdr))
                    for i, rid in enumerate(res_map):
                        if rid and i < len(strings):
                            known_res_ids[strings[i]] = rid
            elif ctype in (RES_XML_START_NAMESPACE_TYPE, RES_XML_END_NAMESPACE_TYPE):
                line_no, comment_idx, prefix_idx, uri_idx = struct.unpack_from("<IIII", data, pos + 8)
                events.append(
                    AxmlEvent(
                        kind=ctype,
                        line_number=line_no,
                        comment=s_at(comment_idx),
                        prefix=s_at(prefix_idx),
                        uri=s_at(uri_idx),
                    )
                )
            elif ctype == RES_XML_START_ELEMENT_TYPE:
                line_no, comment_idx = struct.unpack_from("<II", data, pos + 8)
                ns_idx, name_idx, attr_start, attr_size, attr_count, id_idx, cls_idx, sty_idx = (
                    struct.unpack_from("<IIHHHHHH", data, pos + chdr)
                )
                attrs: list[AxmlAttr] = []
                attr_pos = pos + chdr + attr_start
                for _ in range(attr_count):
                    a_ns_idx, a_name_idx, a_raw_idx, _tv_size, _tv_res0, a_type, a_data = (
                        struct.unpack_from("<IIIHBBI", data, attr_pos)
                    )
                    a_name = s_at(a_name_idx) or ""
                    a_ns = s_at(a_ns_idx)
                    a_rid = 0
                    if a_ns == ANDROID_NS:
                        if a_name_idx < len(res_map) and res_map[a_name_idx]:
                            a_rid = res_map[a_name_idx]
                        elif a_name in known_res_ids:
                            a_rid = known_res_ids[a_name]
                    attrs.append(
                        AxmlAttr(
                            ns=a_ns,
                            name=a_name,
                            res_id=a_rid,
                            raw_value=s_at(a_raw_idx),
                            value_type=a_type,
                            value_data=a_data,
                            string_value=s_at(a_data) if a_type == TYPE_STRING else None,
                        )
                    )
                    attr_pos += attr_size
                events.append(
                    AxmlEvent(
                        kind=ctype,
                        line_number=line_no,
                        comment=s_at(comment_idx),
                        ns=s_at(ns_idx),
                        name=s_at(name_idx),
                        attrs=attrs,
                        id_index=id_idx,
                        class_index=cls_idx,
                        style_index=sty_idx,
                    )
                )
            elif ctype == RES_XML_END_ELEMENT_TYPE:
                line_no, comment_idx, ns_idx, name_idx = struct.unpack_from("<IIII", data, pos + 8)
                events.append(
                    AxmlEvent(
                        kind=ctype,
                        line_number=line_no,
                        comment=s_at(comment_idx),
                        ns=s_at(ns_idx),
                        name=s_at(name_idx),
                    )
                )
            elif ctype == RES_XML_CDATA_TYPE:
                line_no, comment_idx, data_idx, _tv_size, _tv_res0, t_type, t_data = (
                    struct.unpack_from("<IIIHBBI", data, pos + 8)
                )
                events.append(
                    AxmlEvent(
                        kind=ctype,
                        line_number=line_no,
                        comment=s_at(comment_idx),
                        cdata_text=s_at(data_idx),
                        cdata_type=t_type,
                        cdata_data=t_data,
                    )
                )
            else:
                events.append(AxmlEvent(kind=ctype, raw_chunk=data[pos : pos + csize]))
            pos += csize

        return cls(events, known_res_ids)

    def serialize(self) -> bytes:
        # 1. Determine all resource-mapped strings (MUST occupy indices 0..M-1)
        res_name_to_id: dict[str, int] = {}
        for ev in self.events:
            if ev.kind != RES_XML_START_ELEMENT_TYPE:
                continue
            for attr in ev.attrs:
                if attr.res_id:
                    res_name_to_id[attr.name] = attr.res_id

        # Sort resource-mapped names by ascending res_id for determinism
        res_entries = sorted(res_name_to_id.items(), key=lambda kv: (kv[1], kv[0]))
        strings: list[str] = []
        str_index: dict[str, int] = {}
        res_map: list[int] = []

        for name, rid in res_entries:
            str_index[name] = len(strings)
            strings.append(name)
            res_map.append(rid)

        def intern(val: str | None) -> int:
            if val is None:
                return NO_INDEX
            idx = str_index.get(val)
            if idx is not None:
                return idx
            idx = len(strings)
            str_index[val] = idx
            strings.append(val)
            return idx

        # Intern all strings across all events
        for ev in self.events:
            if ev.raw_chunk is not None:
                continue
            if ev.comment is not None:
                intern(ev.comment)
            if ev.kind in (RES_XML_START_NAMESPACE_TYPE, RES_XML_END_NAMESPACE_TYPE):
                intern(ev.prefix)
                intern(ev.uri)
            elif ev.kind == RES_XML_START_ELEMENT_TYPE:
                intern(ev.ns)
                intern(ev.name)
                for attr in ev.attrs:
                    intern(attr.ns)
                    intern(attr.name)
                    if attr.raw_value is not None:
                        intern(attr.raw_value)
                    if attr.value_type == TYPE_STRING and attr.string_value is not None:
                        intern(attr.string_value)
            elif ev.kind == RES_XML_END_ELEMENT_TYPE:
                intern(ev.ns)
                intern(ev.name)
            elif ev.kind == RES_XML_CDATA_TYPE:
                intern(ev.cdata_text)

        # 2. Serialize chunks
        body = bytearray()
        body.extend(_encode_utf16_pool(strings))
        if res_map:
            body.extend(struct.pack("<HHI", RES_XML_RESOURCE_MAP_TYPE, 8, 8 + 4 * len(res_map)))
            body.extend(struct.pack(f"<{len(res_map)}I", *res_map))

        for ev in self.events:
            if ev.raw_chunk is not None:
                body.extend(ev.raw_chunk)
                continue
            if ev.kind in (RES_XML_START_NAMESPACE_TYPE, RES_XML_END_NAMESPACE_TYPE):
                body.extend(
                    struct.pack(
                        "<HHIIIII",
                        ev.kind,
                        16,
                        24,
                        ev.line_number,
                        intern(ev.comment),
                        intern(ev.prefix),
                        intern(ev.uri),
                    )
                )
            elif ev.kind == RES_XML_START_ELEMENT_TYPE:
                id_attr = ev.attrs[ev.id_index - 1] if 1 <= ev.id_index <= len(ev.attrs) else None
                cls_attr = ev.attrs[ev.class_index - 1] if 1 <= ev.class_index <= len(ev.attrs) else None
                sty_attr = ev.attrs[ev.style_index - 1] if 1 <= ev.style_index <= len(ev.attrs) else None

                # Android ResXMLTree requires resource-ID attrs sorted ascending before non-res-ID attrs
                sorted_attrs = sorted(
                    ev.attrs,
                    key=lambda a: (0 if a.res_id else 1, a.res_id if a.res_id else 0),
                )
                new_id_idx = (sorted_attrs.index(id_attr) + 1) if id_attr is not None else 0
                new_cls_idx = (sorted_attrs.index(cls_attr) + 1) if cls_attr is not None else 0
                new_sty_idx = (sorted_attrs.index(sty_attr) + 1) if sty_attr is not None else 0

                attr_bytes = bytearray()
                for attr in sorted_attrs:
                    data_val = (
                        intern(attr.string_value)
                        if attr.value_type == TYPE_STRING and attr.string_value is not None
                        else attr.value_data
                    )
                    raw_val = (
                        intern(attr.string_value)
                        if attr.value_type == TYPE_STRING and attr.string_value is not None and attr.raw_value == attr.string_value
                        else intern(attr.raw_value)
                    )
                    attr_bytes.extend(
                        struct.pack(
                            "<IIIHBBI",
                            intern(attr.ns),
                            intern(attr.name),
                            raw_val,
                            8,  # TypedValue.size
                            0,  # TypedValue.res0
                            attr.value_type,
                            data_val,
                        )
                    )
                csize = 16 + 20 + len(attr_bytes)
                body.extend(struct.pack("<HHII", RES_XML_START_ELEMENT_TYPE, 16, csize, ev.line_number))
                body.extend(struct.pack("<I", intern(ev.comment)))
                body.extend(
                    struct.pack(
                        "<IIHHHHHH",
                        intern(ev.ns),
                        intern(ev.name),
                        20,  # attributeStart
                        20,  # attributeSize
                        len(sorted_attrs),
                        new_id_idx,
                        new_cls_idx,
                        new_sty_idx,
                    )
                )
                body.extend(attr_bytes)
            elif ev.kind == RES_XML_END_ELEMENT_TYPE:
                body.extend(
                    struct.pack(
                        "<HHIIII",
                        RES_XML_END_ELEMENT_TYPE,
                        16,
                        24,
                        ev.line_number,
                        intern(ev.comment),
                        intern(ev.ns),
                    )
                )
                body.extend(struct.pack("<I", intern(ev.name)))
            elif ev.kind == RES_XML_CDATA_TYPE:
                body.extend(
                    struct.pack(
                        "<HHIIIIHBBI",
                        RES_XML_CDATA_TYPE,
                        16,
                        28,
                        ev.line_number,
                        intern(ev.comment),
                        intern(ev.cdata_text),
                        8,
                        0,
                        ev.cdata_type,
                        ev.cdata_data,
                    )
                )

        total_size = 8 + len(body)
        return struct.pack("<HHI", RES_XML_TYPE, 8, total_size) + bytes(body)


def _get_attr(ev: AxmlEvent, name: str, ns: str | None = ANDROID_NS) -> AxmlAttr | None:
    for a in ev.attrs:
        if a.name == name and a.ns == ns:
            return a
    return None


def _attr_str_value(attr: AxmlAttr | None) -> str | None:
    if attr is None:
        return None
    if attr.value_type == TYPE_STRING and attr.string_value is not None:
        return attr.string_value
    return attr.raw_value


def _set_str_attr(ev: AxmlEvent, name: str, value: str, ns: str | None = ANDROID_NS) -> None:
    rid = ATTR_RES_IDS.get(name, 0) if ns == ANDROID_NS else 0
    existing = _get_attr(ev, name, ns)
    if existing is not None:
        existing.res_id = rid or existing.res_id
        existing.raw_value = value
        existing.value_type = TYPE_STRING
        existing.value_data = 0
        existing.string_value = value
        return
    ev.attrs.append(
        AxmlAttr(
            ns=ns,
            name=name,
            res_id=rid,
            raw_value=value,
            value_type=TYPE_STRING,
            value_data=0,
            string_value=value,
        )
    )


def _set_bool_attr(ev: AxmlEvent, name: str, value: bool, ns: str | None = ANDROID_NS) -> None:
    rid = ATTR_RES_IDS.get(name, 0) if ns == ANDROID_NS else 0
    data = 0xFFFFFFFF if value else 0x00000000
    existing = _get_attr(ev, name, ns)
    if existing is not None:
        existing.res_id = rid or existing.res_id
        existing.raw_value = None
        existing.value_type = TYPE_INT_BOOLEAN
        existing.value_data = data
        existing.string_value = None
        return
    ev.attrs.append(
        AxmlAttr(
            ns=ns,
            name=name,
            res_id=rid,
            raw_value=None,
            value_type=TYPE_INT_BOOLEAN,
            value_data=data,
            string_value=None,
        )
    )


def _set_hex_attr(ev: AxmlEvent, name: str, value: int, ns: str | None = ANDROID_NS) -> None:
    rid = ATTR_RES_IDS.get(name, 0) if ns == ANDROID_NS else 0
    existing = _get_attr(ev, name, ns)
    if existing is not None:
        existing.res_id = rid or existing.res_id
        existing.raw_value = None
        existing.value_type = TYPE_INT_HEX
        existing.value_data = value
        existing.string_value = None
        return
    ev.attrs.append(
        AxmlAttr(
            ns=ns,
            name=name,
            res_id=rid,
            raw_value=None,
            value_type=TYPE_INT_HEX,
            value_data=value,
            string_value=None,
        )
    )


def _set_int_attr(ev: AxmlEvent, name: str, value: int, ns: str | None = ANDROID_NS) -> None:
    rid = ATTR_RES_IDS.get(name, 0) if ns == ANDROID_NS else 0
    existing = _get_attr(ev, name, ns)
    if existing is not None:
        existing.res_id = rid or existing.res_id
        existing.raw_value = None
        existing.value_type = TYPE_INT_DEC
        existing.value_data = value
        existing.string_value = None
        return
    ev.attrs.append(
        AxmlAttr(
            ns=ns,
            name=name,
            res_id=rid,
            raw_value=None,
            value_type=TYPE_INT_DEC,
            value_data=value,
            string_value=None,
        )
    )


def _set_ref_attr(ev: AxmlEvent, name: str, res_id_val: int, ns: str | None = ANDROID_NS) -> None:
    rid = ATTR_RES_IDS.get(name, 0) if ns == ANDROID_NS else 0
    existing = _get_attr(ev, name, ns)
    if existing is not None:
        existing.res_id = rid or existing.res_id
        existing.raw_value = None
        existing.value_type = TYPE_REFERENCE
        existing.value_data = res_id_val
        existing.string_value = None
        return
    ev.attrs.append(
        AxmlAttr(
            ns=ns,
            name=name,
            res_id=rid,
            raw_value=None,
            value_type=TYPE_REFERENCE,
            value_data=res_id_val,
            string_value=None,
        )
    )


def build_accessibility_config_axml() -> bytes:
    """Build compiled binary AXML for res/xml/pult_a11y_service.xml."""
    root = AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="accessibility-service")
    _set_hex_attr(root, "accessibilityEventTypes", 0xFFFFFFFF)
    _set_hex_attr(root, "accessibilityFeedbackType", 0x00000010)  # feedbackGeneric
    # flagDefault (0x1) | flagIncludeNotImportantViews (0x2) | flagReportViewIds (0x10) | flagRetrieveInteractiveWindows (0x40)
    _set_hex_attr(root, "accessibilityFlags", 0x00000053)
    _set_bool_attr(root, "canRetrieveWindowContent", True)
    _set_bool_attr(root, "canPerformGestures", True)
    _set_bool_attr(root, "canTakeScreenshot", True)
    _set_int_attr(root, "notificationTimeout", 100)
    events = [
        AxmlEvent(kind=RES_XML_START_NAMESPACE_TYPE, line_number=1, prefix="android", uri=ANDROID_NS),
        root,
        AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="accessibility-service"),
        AxmlEvent(kind=RES_XML_END_NAMESPACE_TYPE, line_number=1, prefix="android", uri=ANDROID_NS),
    ]
    return AxmlDocument(events).serialize()


def _make_element_pair(tag: str, attrs: list[AxmlAttr], line_no: int = 1) -> list[AxmlEvent]:
    return [
        AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=line_no, ns=None, name=tag, attrs=attrs),
        AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=line_no, ns=None, name=tag),
    ]


def _resolve_class(pkg: str, name: str) -> str:
    if name.startswith("."):
        return pkg + name
    if "." in name:
        return name
    return f"{pkg}.{name}"


def inspect_binary_manifest(axml_bytes: bytes) -> dict[str, Any]:
    """Read key metadata from a compiled binary AndroidManifest.xml without apktool."""
    doc = AxmlDocument.parse(axml_bytes)
    pkg = ""
    min_sdk = 24
    target_sdk = None
    app_name = None
    net_sec_present = False
    cleartext_attr = None
    permissions: list[str] = []
    providers: list[dict[str, str]] = []
    services: list[str] = []
    receivers: list[str] = []
    required_split_types: list[str] = []
    is_split_required = False

    depth = 0
    for ev in doc.events:
        if ev.kind == RES_XML_START_ELEMENT_TYPE:
            depth += 1
            if depth == 1 and ev.name == "manifest":
                p = _attr_str_value(_get_attr(ev, "package", ns=None))
                if p:
                    pkg = p
                rst = _attr_str_value(_get_attr(ev, "requiredSplitTypes"))
                if rst:
                    required_split_types = [t.strip() for t in rst.split(",") if t.strip()]
            elif depth == 2 and ev.name == "uses-sdk":
                ms = _get_attr(ev, "minSdkVersion")
                if ms and ms.value_type in (TYPE_INT_DEC, TYPE_INT_HEX):
                    min_sdk = ms.value_data
                elif ms and ms.raw_value and ms.raw_value.isdigit():
                    min_sdk = int(ms.raw_value)
                ts = _get_attr(ev, "targetSdkVersion")
                if ts and ts.value_type in (TYPE_INT_DEC, TYPE_INT_HEX):
                    target_sdk = ts.value_data
            elif depth == 2 and ev.name == "uses-permission":
                pname = _attr_str_value(_get_attr(ev, "name"))
                if pname:
                    permissions.append(pname)
            elif depth == 2 and ev.name == "application":
                app_name = _attr_str_value(_get_attr(ev, "name"))
                net_sec_present = _get_attr(ev, "networkSecurityConfig") is not None
                ct = _get_attr(ev, "usesCleartextTraffic")
                if ct is not None:
                    cleartext_attr = bool(ct.value_data)
                sr = _get_attr(ev, "isSplitRequired")
                if sr is not None and bool(sr.value_data):
                    is_split_required = True
            elif depth == 3 and ev.name == "meta-data":
                mname = _attr_str_value(_get_attr(ev, "name"))
                if mname == "com.android.vending.splits.required":
                    mval = _get_attr(ev, "value")
                    if mval is not None:
                        if mval.value_type == TYPE_STRING:
                            if (mval.string_value or "").strip().lower() == "true":
                                is_split_required = True
                        elif bool(mval.value_data):
                            is_split_required = True
            elif depth == 3 and ev.name == "provider":
                providers.append(
                    {
                        "name": _attr_str_value(_get_attr(ev, "name")) or "",
                        "authorities": _attr_str_value(_get_attr(ev, "authorities")) or "",
                    }
                )
            elif depth == 3 and ev.name == "service":
                sname = _attr_str_value(_get_attr(ev, "name"))
                if sname:
                    services.append(sname)
            elif depth == 3 and ev.name == "receiver":
                rname = _attr_str_value(_get_attr(ev, "name"))
                if rname:
                    receivers.append(rname)
        elif ev.kind == RES_XML_END_ELEMENT_TYPE:
            depth = max(0, depth - 1)

    return {
        "package": pkg,
        "min_sdk": min_sdk,
        "target_sdk": target_sdk,
        "app_name": app_name,
        "network_security_config": net_sec_present,
        "uses_cleartext_traffic": cleartext_attr,
        "permissions": permissions,
        "providers": providers,
        "services": services,
        "receivers": receivers,
        "required_split_types": required_split_types,
        "is_split_required": is_split_required,
    }


def patch_binary_manifest(
    axml_bytes: bytes,
    pult_pkg: str,
    base_url: str = "",
    cleartext: bool | None = None,
    app_label: str | None = None,
    enable_shizuku: bool = True,
    foreground_service: bool = False,
    autostart: bool = False,
    enable_accessibility: bool = False,
    a11y_res_id: int = 0,
) -> tuple[bytes, str | None, str, int]:
    """
    Patch binary AndroidManifest.xml directly while preserving ALL unknown API tags/attrs.
    Returns (patched_bytes, orig_app_class_or_None, package_name, min_sdk).
    """
    doc = AxmlDocument.parse(axml_bytes)
    info = inspect_binary_manifest(axml_bytes)
    pkg = info["package"]
    min_sdk = int(info["min_sdk"])
    orig_app_raw = info["app_name"]
    pult_class = f"{pult_pkg}.PultApp"

    if not pkg:
        raise SystemExit("AndroidManifest.xml не содержит атрибут package")

    if orig_app_raw:
        resolved_orig = _resolve_class(pkg, orig_app_raw)
        if resolved_orig in (pult_class, "dev.pult.sdk.PultApp"):
            raise SystemExit(
                f"APK уже содержит Пульт SDK ({resolved_orig}) — возьмите исходный непатченный APK"
            )
    else:
        resolved_orig = None

    wanted_perms = [
        "android.permission.INTERNET",
        "android.permission.VIBRATE",
        "android.permission.ACCESS_NETWORK_STATE",
        "android.permission.QUERY_ALL_PACKAGES",
        "android.permission.SYSTEM_ALERT_WINDOW",
    ]
    if enable_shizuku:
        wanted_perms.append("moe.shizuku.manager.permission.API_V23")
    if foreground_service:
        wanted_perms.extend(
            [
                "android.permission.FOREGROUND_SERVICE",
                "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
                "android.permission.POST_NOTIFICATIONS",
                "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS",
                "android.permission.WAKE_LOCK",
            ]
        )
    if autostart:
        wanted_perms.append("android.permission.RECEIVE_BOOT_COMPLETED")
    if enable_accessibility:
        wanted_perms.extend(
            [
                "android.permission.MANAGE_EXTERNAL_STORAGE",
                "android.permission.REQUEST_INSTALL_PACKAGES",
                "android.permission.READ_EXTERNAL_STORAGE",
                "android.permission.WRITE_EXTERNAL_STORAGE",
            ]
        )

    existing_perms = set(info["permissions"])
    missing_perms = [p for p in wanted_perms if p not in existing_perms]

    # Locate <application> start and matching </application> end index
    app_start_idx = -1
    app_end_idx = -1
    depth = 0
    for i, ev in enumerate(doc.events):
        if ev.kind == RES_XML_START_ELEMENT_TYPE:
            depth += 1
            if depth == 2 and ev.name == "application" and app_start_idx < 0:
                app_start_idx = i
        elif ev.kind == RES_XML_END_ELEMENT_TYPE:
            if depth == 2 and ev.name == "application" and app_start_idx >= 0 and app_end_idx < 0:
                app_end_idx = i
            depth = max(0, depth - 1)

    if app_start_idx < 0 or app_end_idx < 0:
        raise SystemExit("неожиданная структура AndroidManifest.xml (нет <application>)")

    app_ev = doc.events[app_start_idx]

    # Set android:name -> PultApp
    _set_str_attr(app_ev, "name", pult_class)
    if resolved_orig:
        print(f"  [manifest] application: {orig_app_raw} -> PultApp (extends {resolved_orig})", flush=True)
    else:
        print("  [manifest] application: -> PultApp (extends android.app.Application)", flush=True)

    # Cleartext HTTP support for http:// server URLs
    enable_cleartext = (cleartext is True) or (
        cleartext is None and str(base_url).strip().lower().startswith("http://")
    )
    if enable_cleartext and info["uses_cleartext_traffic"] is not True:
        _set_bool_attr(app_ev, "usesCleartextTraffic", True)
        print('  [manifest] включён usesCleartextTraffic="true"', flush=True)
        if info["network_security_config"]:
            print(
                "  [warn] приложение задаёт свой networkSecurityConfig — он может переопределять HTTP",
                flush=True,
            )

    # Optional label override
    if app_label and str(app_label).strip():
        clean_label = str(app_label).strip()[:60]
        _set_str_attr(app_ev, "label", clean_label)
        print(f"  [manifest] android:label -> {clean_label}", flush=True)

    # Build child elements to insert before </application>
    app_children: list[AxmlEvent] = []
    if enable_shizuku:
        shizuku_auth = f"{pkg}.shizuku"
        has_provider = any(p["authorities"] == shizuku_auth for p in info["providers"])
        if not has_provider:
            p_ev = AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="provider")
            _set_str_attr(p_ev, "name", f"{pult_pkg}.PultShizukuProvider")
            _set_str_attr(p_ev, "authorities", shizuku_auth)
            _set_bool_attr(p_ev, "exported", True)
            _set_bool_attr(p_ev, "multiprocess", False)
            _set_str_attr(p_ev, "permission", "android.permission.INTERACT_ACROSS_USERS_FULL")
            app_children.extend(
                [p_ev, AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="provider")]
            )
            print(f"  [manifest] добавлен Shizuku provider ({shizuku_auth})", flush=True)

    if foreground_service:
        fgs_name = f"{pult_pkg}.PultForegroundService"
        if fgs_name not in info["services"]:
            s_ev = AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="service")
            _set_str_attr(s_ev, "name", fgs_name)
            _set_bool_attr(s_ev, "exported", False)
            _set_hex_attr(s_ev, "foregroundServiceType", FGS_TYPE_DATA_SYNC)
            app_children.extend(
                [s_ev, AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="service")]
            )
            print(f"  [manifest] добавлен сервис {fgs_name}", flush=True)

    if autostart:
        rcv_name = f"{pult_pkg}.PultBootReceiver"
        if rcv_name not in info["receivers"]:
            r_ev = AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="receiver")
            _set_str_attr(r_ev, "name", rcv_name)
            _set_bool_attr(r_ev, "exported", True)
            app_children.append(r_ev)
            app_children.append(
                AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="intent-filter")
            )
            for act_name in (
                "android.intent.action.BOOT_COMPLETED",
                "android.intent.action.QUICKBOOT_POWERON",
                "android.intent.action.MY_PACKAGE_REPLACED",
            ):
                a_ev = AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="action")
                _set_str_attr(a_ev, "name", act_name)
                app_children.extend(
                    [a_ev, AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="action")]
                )
            app_children.append(
                AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="intent-filter")
            )
            app_children.append(
                AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="receiver")
            )
            print(f"  [manifest] добавлен receiver {rcv_name}", flush=True)

    if enable_accessibility and a11y_res_id:
        a11y_name = f"{pult_pkg}.PultAccessibilityService"
        if a11y_name not in info["services"]:
            s_ev = AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="service")
            _set_str_attr(s_ev, "name", a11y_name)
            _set_str_attr(s_ev, "permission", "android.permission.BIND_ACCESSIBILITY_SERVICE")
            _set_bool_attr(s_ev, "exported", True)
            _set_str_attr(s_ev, "label", "Пульт")
            app_children.append(s_ev)
            app_children.append(
                AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="intent-filter")
            )
            a_ev = AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="action")
            _set_str_attr(a_ev, "name", "android.accessibilityservice.AccessibilityService")
            app_children.extend(
                [a_ev, AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="action")]
            )
            app_children.append(
                AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="intent-filter")
            )
            m_ev = AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="meta-data")
            _set_str_attr(m_ev, "name", "android.accessibilityservice")
            _set_ref_attr(m_ev, "resource", a11y_res_id)
            app_children.extend(
                [m_ev, AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="meta-data")]
            )
            app_children.append(
                AxmlEvent(kind=RES_XML_END_ELEMENT_TYPE, line_number=1, ns=None, name="service")
            )
            print(f"  [manifest] добавлен сервис {a11y_name} (без Shizuku/root, res=0x{a11y_res_id:08x})", flush=True)

    # Insert app children right before </application>
    if app_children:
        doc.events[app_end_idx:app_end_idx] = app_children

    # Insert missing <uses-permission> right before <application>
    perm_events: list[AxmlEvent] = []
    for perm_name in missing_perms:
        ev = AxmlEvent(kind=RES_XML_START_ELEMENT_TYPE, line_number=1, ns=None, name="uses-permission")
        _set_str_attr(ev, "name", perm_name)
        perm_events.extend(_make_element_pair("uses-permission", ev.attrs, line_no=1))
        print(f"  [manifest] добавлено {perm_name.rsplit('.', 1)[-1]}", flush=True)
    if perm_events:
        doc.events[app_start_idx:app_start_idx] = perm_events

    return doc.serialize(), resolved_orig, pkg, min_sdk
