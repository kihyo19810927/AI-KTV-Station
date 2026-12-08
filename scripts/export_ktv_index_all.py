#!/usr/bin/env python3
"""生成 AI-KTV Station 全量曲库索引。

只读取媒体文件名、相对路径和文件大小，不上传、删除、修改或探测媒体内容。
默认递归扫描 MountRoot 下全部目录，并输出与 Station 当前 importer 兼容的
JSON / JSONL 结构。

Python 3.8+，无第三方依赖。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import unicodedata
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Set, Tuple


DEFAULT_EXTENSIONS: Set[str] = {
    ".mkv",
    ".mpg",
    ".mpeg",
    ".mp4",
    ".avi",
    ".vob",
    ".wmv",
    ".ts",
    ".m2ts",
}

LANGUAGES = {
    "国语",
    "粤语",
    "英语",
    "日语",
    "韩语",
    "闽南语",
    "客家语",
    "纯音乐",
}

CATEGORIES = {
    "流行",
    "流行歌曲",
    "合唱",
    "儿歌",
    "民歌",
    "摇滚",
    "经典",
    "舞曲",
    "DJ",
    "古典",
    "轻音乐",
    "影视",
    "电子",
    "朋克",
    "嘻哈",
    "民谣",
}

SEPARATOR_RE = re.compile(r"\s*[-－–—]\s*")


def parse_song_name(file_name: str) -> Dict[str, Optional[str]]:
    stem = unicodedata.normalize("NFKC", Path(file_name).stem).strip()
    parts = [part.strip() for part in SEPARATOR_RE.split(stem) if part.strip()]

    language: Optional[str] = None
    category: Optional[str] = None
    while len(parts) > 1:
        last = parts[-1]
        if language is None and last in LANGUAGES:
            language = parts.pop()
            continue
        if category is None and last in CATEGORIES:
            category = parts.pop()
            continue
        break

    core = "-".join(parts).strip()
    separator = core.find("-")
    if 0 < separator < len(core) - 1:
        artist = core[:separator].strip()
        title = core[separator + 1 :].strip()
    else:
        artist = "未知歌手"
        title = core or stem

    return {
        "artist": artist,
        "title": title,
        "language": language,
        "category": category,
    }


def iter_media_files(
    root: Path,
    excluded_directories: Set[str],
    extensions: Set[str],
) -> Iterable[Path]:
    print(f"扫描根目录：{root}")

    for current, dir_names, file_names in os.walk(
        root, topdown=True, followlinks=False
    ):
        dir_names[:] = sorted(
            name for name in dir_names if name not in excluded_directories
        )
        current_path = Path(current)

        for file_name in sorted(file_names):
            path = current_path / file_name
            if path.suffix.lower() in extensions:
                yield path


def build_records(
    root: Path,
    excluded_directories: Set[str],
    extensions: Set[str],
) -> List[Dict[str, object]]:
    records: List[Dict[str, object]] = []
    errors: List[str] = []

    for path in iter_media_files(root, excluded_directories, extensions):
        try:
            relative = path.relative_to(root).as_posix()
            segments = relative.split("/")
            top_folder = segments[0] if len(segments) > 1 else ""
            stat = path.stat()
            metadata = parse_song_name(path.name)

            # 保持 Station 当前 importer 的 JSON schema 不变。
            # yearFolder 作为兼容字段，现表示相对 MountRoot 的第一级目录。
            records.append(
                {
                    "relativePath": relative,
                    "fileName": path.name,
                    "extension": path.suffix.lower(),
                    "sizeBytes": stat.st_size,
                    "yearFolder": top_folder,
                    "artist": metadata["artist"],
                    "title": metadata["title"],
                    "language": metadata["language"],
                    "category": metadata["category"],
                    "canonicalFileName": path.name,
                    "durationMs": None,
                    "probeStatus": "NotProbed",
                }
            )

            if len(records) % 500 == 0:
                print(f"已发现 {len(records)} 首")
        except OSError as exc:
            errors.append(f"{path}: {exc}")

    if errors:
        print("扫描存在错误，未写出不完整索引：", file=sys.stderr)
        for error in errors:
            print(f"  {error}", file=sys.stderr)
        raise RuntimeError("请确认 115/NAS 挂载在线、目录权限正常后重试。")

    records.sort(key=lambda item: str(item["relativePath"]))
    if not records:
        raise RuntimeError("没有找到可导出的媒体文件。")
    return records


def atomic_write(path: Path, write_func) -> None:
    path = path.expanduser().resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary_name: Optional[str] = None

    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="\n",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as stream:
            temporary_name = stream.name
            write_func(stream)

        os.replace(temporary_name, path)
        temporary_name = None
    finally:
        if temporary_name:
            try:
                os.unlink(temporary_name)
            except FileNotFoundError:
                pass


def write_jsonl(path: Path, records: Sequence[Dict[str, object]]) -> None:
    def write(stream) -> None:
        for record in records:
            stream.write(
                json.dumps(record, ensure_ascii=False, separators=(",", ":"))
                + "\n"
            )

    atomic_write(path, write)


def write_json(path: Path, records: Sequence[Dict[str, object]]) -> None:
    def write(stream) -> None:
        json.dump(records, stream, ensure_ascii=False, indent=2)
        stream.write("\n")

    atomic_write(path, write)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="递归扫描 115/NAS KTV 根目录并生成 AI-KTV Station JSONL/JSON 索引"
    )
    parser.add_argument(
        "--mount-root",
        required=True,
        help="115/NAS 挂载的 KTV_TEST 根目录",
    )
    parser.add_argument(
        "--output-jsonl",
        default="./ktv_songs_index.jsonl",
        help="输出 JSONL 路径，默认写到当前目录",
    )
    parser.add_argument(
        "--output-json",
        default="./ktv_songs_index.json",
        help="输出 JSON 数组路径，默认写到当前目录",
    )
    parser.add_argument(
        "--exclude-dir",
        dest="excluded_directories",
        action="append",
        default=[],
        help="按目录名排除，可重复传入；默认不排除任何目录",
    )
    parser.add_argument(
        "--extension",
        dest="extensions",
        action="append",
        help=(
            "媒体扩展名，可重复传入；默认扫描 "
            + ",".join(sorted(DEFAULT_EXTENSIONS))
        ),
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    root = Path(args.mount_root).expanduser().resolve()
    if not root.is_dir():
        print(f"错误：挂载目录不存在或不可访问：{root}", file=sys.stderr)
        return 2

    excluded = set(args.excluded_directories)
    extensions = {
        value.lower() if value.startswith(".") else f".{value.lower()}"
        for value in (args.extensions or sorted(DEFAULT_EXTENSIONS))
    }

    try:
        records = build_records(root, excluded, extensions)
        write_jsonl(Path(args.output_jsonl), records)
        write_json(Path(args.output_json), records)
    except (OSError, RuntimeError) as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1

    print(f"完成：{len(records)} 首")
    print(f"JSONL：{Path(args.output_jsonl).expanduser().resolve()}")
    print(f"JSON ：{Path(args.output_json).expanduser().resolve()}")
    print("扫描范围：MountRoot 下全部子目录")
    print("JSON schema：保持 Station 当前 importer 格式不变")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
