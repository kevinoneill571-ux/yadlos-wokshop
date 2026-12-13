import argparse
from pathlib import Path
from base64 import b64encode
from html.parser import HTMLParser
import json

workshop = Path(__file__).resolve().parent
root = workshop.parent
options = argparse.ArgumentParser(description='Render the workshop webview.')
options.add_argument('--check-fixtures', action='store_true')
args = options.parse_args()
fragment = (workshop / 'band-room.fragment.html').read_text()
time_parser = (workshop / 'crate-digger/web/js/parse-time.js').read_text()
fragment = fragment.replace('/* WORKSHOP_PARSE_TIME */', time_parser.rstrip())
assets = {
    'PHOTO_ASSET': ('image/jpeg','rehearsal.jpg'),
    'BOARD_AUDIO_ASSET': ('audio/wav','board-preview.wav'),
    'VIDEO_CLIP_ASSET': ('video/mp4','sample-video.mp4')
}

class Tags(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tags = []
    def handle_starttag(self,tag,attrs):
        self.tags.append([tag,dict(attrs)])

if args.check_fixtures:
    directory = root / 'dist-workshop' / 'checks'
    directory.mkdir(parents=True,exist_ok=True)
    parser = Tags()
    parser.feed(fragment)
    (directory / 'band-room-tags.json').write_text(json.dumps(parser.tags))
    (directory / 'band-room.js').write_text(fragment.split('<script>',1)[1].split('</script>',1)[0])

for key,(mime,name) in assets.items():
    fragment = fragment.replace(key,'data:' + mime + ';base64,' + b64encode((workshop/'samples'/name).read_bytes()).decode())

desktop = root / 'app' / 'public' / 'band-room.html'
desktop.parent.mkdir(parents=True,exist_ok=True)
desktop.write_text('''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Yadlo's Workshop</title>
<style>
:root{color-scheme:dark;background:#13102a}
body{margin:0;padding:14px;box-sizing:border-box}
#band-room{max-width:1320px;margin:0 auto}
#band-room i[data-lucide] {font-style:normal}
#band-room [data-lucide="audio-lines"]::before {content:"▥"}
#band-room [data-lucide="play"]::before {content:"▶"}
#band-room [data-lucide="pause"]::before {content:"Ⅱ";font-weight:800}
#band-room [data-lucide="chevron-left"]::before {content:"‹"}
#band-room [data-lucide="chevron-right"]::before {content:"›"}
#band-room [data-lucide="arrow-left"]::before {content:"←"}
#band-room [data-lucide="arrow-right"]::before {content:"→"}
#band-room i[data-lucide="trash-2"] {width:14px;height:14px;background:currentColor;mask:center / contain no-repeat url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 6h18M8 6V3h8v3m3 0-1 15H6L5 6m5 4v7m4-7v7'/%3E%3C/svg%3E")}
#band-room [data-lucide="scissors"]::before {content:"✂"}
#band-room [data-lucide="sparkles"]::before {content:"✧"}
#band-room [data-lucide="upload"]::before {content:"↑"}
#band-room [data-lucide="arrow-up-right"]::before {content:"↗"}
#band-room [data-lucide="volume-2"]::before {content:"♪"}
#band-room [data-lucide="volume-x"]::before {content:"×"}
</style>
<script src="./bandroom-native.js"></script>
<script src="./bandroom-color.js"></script>
<script src="./bandroom-auto-cut.js"></script>
</head>
<body>
''' + fragment + '''
</body>
</html>
''')
