"""Make MIMO voice clips for demo/index.html with edge-tts (needs internet: the text goes to Microsoft's online voice service).

The page plays voice/<pack>/<set>NNNN.mp3, where <set> is l (VOICE_LINES), v (VOICE2_LINES) or s (VOICE3_LINES)
and NNNN is the line's position in that list. This script reads the three lists straight from the page,
so run it again whenever the dialogue changes.

  pip install edge-tts
  py tools/make_voice_pack.py                                   # main voice: fill in missing clips in demo/voice/
  py tools/make_voice_pack.py --voice th-TH-NiwatNeural --out demo/voice/niwat   # the "MIMO เสียงผู้ชาย" pack

Existing files are kept (use --force to remake them). Thai voices on edge-tts: th-TH-PremwadeeNeural, th-TH-NiwatNeural.

Every run also rewrites demo/voice/manifest.json, the list of which clips each pack has. The page reads it to
start with a voice that has every line (so the voice never changes in the middle of play) and to skip clips that are not there.
After adding or deleting clips by hand, rebuild just the list:  py tools/make_voice_pack.py --manifest
"""
import argparse
import asyncio
import json
import re
from pathlib import Path

import edge_tts

ROOT = Path(__file__).resolve().parent.parent
EMOJI = re.compile("[\U0001F300-\U0001FAFF☀-➿️]")


def clean(t: str) -> str:
    # same clean-up as vClean() in the page, so the spoken text matches the lookup key
    return re.sub(r"\s+", " ", EMOJI.sub("", t)).strip()


def read_lines(page: Path) -> dict:
    html = page.read_text(encoding="utf-8")
    out = {}
    for key, name in (("l", "VOICE_LINES"), ("v", "VOICE2_LINES"), ("s", "VOICE3_LINES")):
        m = re.search(r"const %s=(\[.*\]);" % name, html)
        if m:
            out[key] = json.loads(m.group(1))
    return out


def write_manifest(page: Path, lists: dict) -> None:
    """voice/manifest.json: for each pack folder, one string per set with "1" where the clip file exists."""
    root = page.parent / "voice"
    packs = {}
    for d in [root, *sorted(p for p in root.iterdir() if p.is_dir())]:
        sets = {k: "".join("1" if (d / f"{k}{i:04d}.mp3").exists() else "0" for i in range(len(v))) for k, v in lists.items()}
        if any("1" in b for b in sets.values()):
            packs["" if d == root else d.name + "/"] = sets
    f = root / "manifest.json"
    f.write_text(json.dumps({"made_by": "tools/make_voice_pack.py", "packs": packs}, separators=(",", ":")) + "\n", encoding="utf-8")
    total = sum(len(v) for v in lists.values())
    for name, sets in packs.items():
        print(f"  voice/{name or '(main)'}: {sum(b.count('1') for b in sets.values())}/{total} clips")
    print("updated", f)


async def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--page", default=str(ROOT / "demo" / "index.html"))
    ap.add_argument("--out", default=str(ROOT / "demo" / "voice"), help="folder for the clips (demo/voice is the main voice)")
    ap.add_argument("--voice", default="th-TH-PremwadeeNeural")
    ap.add_argument("--sets", default="l,v,s", help="which lists to voice: l, v, s")
    ap.add_argument("--rate", default="+0%")
    ap.add_argument("--pitch", default="+0Hz")
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--tries", type=int, default=4, help="attempts per clip before giving up")
    ap.add_argument("--force", action="store_true", help="remake clips that already exist")
    ap.add_argument("--manifest", action="store_true", help="only rewrite voice/manifest.json, make no clips")
    a = ap.parse_args()

    lists = read_lines(Path(a.page))
    if a.manifest:
        write_manifest(Path(a.page), lists)
        return
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    todo = []
    for key in a.sets.split(","):
        for i, text in enumerate(lists.get(key.strip(), [])):
            f = out / f"{key.strip()}{i:04d}.mp3"
            if a.force or not f.exists():
                todo.append((f, clean(text)))
    print(f"{len(todo)} clips to make with {a.voice} -> {out}")

    sem = asyncio.Semaphore(a.jobs)
    failed = []
    done = 0

    async def one(f: Path, text: str) -> None:
        nonlocal done
        async with sem:
            tmp = f.with_suffix(".part")
            for attempt in range(a.tries):
                try:
                    await edge_tts.Communicate(text, a.voice, rate=a.rate, pitch=a.pitch).save(str(tmp))
                    if tmp.stat().st_size == 0:
                        raise RuntimeError("empty audio")
                    tmp.replace(f)
                    break
                except Exception as e:  # network hiccups or a busy voice: try again a few times
                    if attempt == a.tries - 1:
                        failed.append((f.name, f"{type(e).__name__}: {str(e)[:80]}"))
                    else:
                        await asyncio.sleep(2 * (attempt + 1))
            tmp.unlink(missing_ok=True)
            done += 1
            if done % 25 == 0 or done == len(todo):
                print(f"  {done}/{len(todo)}")

    await asyncio.gather(*(one(f, t) for f, t in todo))
    print(f"made {len(todo) - len(failed)}, failed {len(failed)}")
    if failed:
        print("run the same command again to retry the failed ones:")
        for name, err in failed[:20]:
            print("  ", name, err)
    write_manifest(Path(a.page), lists)


if __name__ == "__main__":
    asyncio.run(main())
