# Builds the Ulanzi Studio preset that makes an Ulanzi Dial (D100H) drive Honk!.
#
#   python scripts/make-ulanzi-profile.py               the file kept in the repository (no one's device in it)
#   python scripts/make-ulanzi-profile.py --este-dial   with this computer's Dial in it
#
# Writes "extras/ulanzi/Honk - Ulanzi Dial.ulanziDeckProfile": in Ulanzi Studio,
# import it as a profile for the Dial. The file is what Ulanzi Studio itself
# exports: a line "#Version: 2" followed by a zip holding one profile folder
# (manifest.json, an icon and one page with the actions).
#
# The three top buttons send Honk!'s own shortcuts (Alt+Shift+Z / M / T). The
# dial and the side buttons send F13 to F23, keys no keyboard has, which Honk!
# reads (see CONTROLLER in main.js): what each does depends on whether a
# lesson is being recorded or edited.
import io
import json
import os
import sys
import uuid
import zipfile

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, '..', 'extras', 'ulanzi', 'Honk - Ulanzi Dial.ulanziDeckProfile')

HOTKEY = 'com.ulanzi.ulanzideck.system.hotkey'  # "Atalho de Teclado"
COMBO = 'com.ulanzi.dial.system.combo'  # "Operação combinada": a button held, the dial turned
SYSTEM = {'Name': 'Sistema', 'UUID': 'com.ulanzi.deck.system', 'Version': '1.0'}
DIAL = {'Name': 'Dial', 'UUID': 'com.ulanzi.dial.system', 'Version': '1.0'}
NS = uuid.UUID('6f1f5b0e-5a1c-4d55-9b5e-486f6e6b2100')  # the same ids on every build


def uid(name):
    return str(uuid.uuid5(NS, name))


def action(kind, plugin, name, text, param):
    return {
        'Action': kind,
        'ActionID': uid('action ' + text),
        'ActionParam': {'Action': kind, **param},
        'LinkedTitle': True,
        'Name': name,
        'Plugin': plugin,
        'State': 0,
        'ViewParam': [{'IconRel': '', 'Text': text}],
    }


def key(text, hotkey):
    return action(HOTKEY, SYSTEM, 'Atalho de Teclado', text, {'Hotkey': hotkey})


def held(text, left, right):
    return action(COMBO, DIAL, 'Operação combinada', text, {'knob_rotate_left': {'Hotkey': left}, 'knob_rotate_right': {'Hotkey': right}})


# Positions are column_row on the Dial's 3 x 3 grid: the top row is the three
# large buttons (left, middle, right); the knob sits at 0_2.
PAGE = {
    'Controllers': [
        {
            'Type': 'Encoder',
            'Actions': {
                '0_2': action(HOTKEY, SYSTEM, 'Atalho de Teclado', 'Tamanho do zoom · Editor: andar no vídeo', {
                    'knob_rotate_left': {'Hotkey': 'F13'},
                    'knob_rotate_right': {'Hotkey': 'F14'},
                    'knob_press': {'Hotkey': 'F15'},
                    'knob_hold_left': {'Hotkey': 'F16'},
                    'knob_hold_right': {'Hotkey': 'F17'},
                }),
            },
        },
        {
            'Type': 'Keypad',
            'Actions': {
                '0_0': key('Zoom', 'Alt+Shift+Z'),
                '1_0': key('Erro', 'Alt+Shift+M'),
                '2_0': key('Transição', 'Alt+Shift+T'),
                '0_1': held('Segurar + girar: layout · Editor: selecionar', 'F18', 'F19'),
                '2_1': held('Segurar + girar: erros e cortes', 'F20', 'F21'),
                '1_1': key('Remover (editor)', 'F22'),
                '1_2': key('Desfazer (editor)', 'F23'),
            },
        },
    ],
    'Icon': '',
    'Name': '',
}


def device_uuid():
    generic = '425031523436350D020D75365603B678'  # the one in Ulanzi's own default preset
    if '--este-dial' not in sys.argv:
        return generic
    # this computer's Dial, when Ulanzi Studio already knows it
    try:
        src = os.path.join(os.environ['APPDATA'], 'Ulanzi', 'UlanziDeck', 'Config', 'device_source.json')
        for d in json.load(open(src, encoding='utf-8')).get('Devices', []):
            if d.get('Model') == 'Dial' and d.get('UUID'):
                return d['UUID']
    except (OSError, KeyError, ValueError):
        pass
    return generic


def main():
    profile = uid('profile')
    page = uid('page')
    root = f'{profile}.ulanziProfile/'
    icon = io.BytesIO()
    Image.open(os.path.join(HERE, '..', 'build', 'icon.png')).resize((144, 144), Image.LANCZOS).save(icon, 'PNG')
    manifest = {
        'Device': {'Model': 'Dial', 'UUID': device_uuid()},
        'Icon': 'honk.png',
        'Name': 'Honk!',
        'Pages': {'Current': page, 'Pages': [page]},
        'Version': '2.0',
    }
    dump = lambda o: json.dumps(o, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_STORED) as z:
        for folder in (root, root + 'Profiles/', f'{root}Profiles/{page}/', f'{root}Profiles/{page}/Files/', f'{root}Profiles/{page}/Images/'):
            z.writestr(zipfile.ZipInfo(folder), b'')
        z.writestr(f'{root}Profiles/{page}/manifest.json', dump(PAGE))
        z.writestr(root + 'manifest.json', dump(manifest))
        # texts are already in Portuguese: nothing to translate on import
        z.writestr(root + 'translator.json', dump({'hotkey': {}, 'source': 'pt_PT', 'tr': {}}))
        z.writestr(root + 'honk.png', icon.getvalue())
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'wb') as f:
        f.write(b'#Version: 2\n' + buf.getvalue())
    print('written:', os.path.normpath(OUT), os.path.getsize(OUT), 'bytes | device', manifest['Device']['UUID'])


if __name__ == '__main__':
    main()
