# Transcreve uma aula com o faster-whisper (local), para o Gravador de Aulas.
#
#   python transcrever.py <audio> <saida.json> [modelo] [auto|cpu|cuda]
#
# Usa a placa de vídeo (NVIDIA) quando dá e, se ela falhar, o processador.
# Enquanto trabalha, escreve o progresso em linhas JSON ({"p": segundos já
# transcritos, "d": duração}); no fim grava o resultado em JSON:
#   {"segments": [{"s": início, "e": fim, "t": texto}], "device", "model", "duration"}
import importlib.util
import json
import os
import sys


def say(**kw):
    print(json.dumps(kw, ensure_ascii=False), flush=True)


def add_gpu_libraries():
    # The NVIDIA libraries the Whisper engine needs (cuBLAS, cuDNN) are often
    # already on the computer inside PyTorch or the nvidia-* pip packages,
    # just not on the search path: point Windows at them.
    dirs = []
    try:
        spec = importlib.util.find_spec('torch')
        if spec and spec.origin:
            dirs.append(os.path.join(os.path.dirname(spec.origin), 'lib'))
    except Exception:
        pass
    for mod in ('nvidia.cublas', 'nvidia.cudnn', 'nvidia.cuda_runtime'):
        try:
            spec = importlib.util.find_spec(mod)
            for base in (spec.submodule_search_locations or []) if spec else []:
                dirs.append(os.path.join(base, 'bin'))
        except Exception:
            pass
    for d in dirs:
        if os.path.isdir(d):
            try:
                os.add_dll_directory(d)
            except Exception:
                pass
            os.environ['PATH'] = d + os.pathsep + os.environ.get('PATH', '')


def main():
    audio, out = sys.argv[1], sys.argv[2]
    model_name = sys.argv[3] if len(sys.argv) > 3 else 'medium'
    want = sys.argv[4] if len(sys.argv) > 4 else 'auto'
    if want != 'cpu':
        add_gpu_libraries()
    from faster_whisper import WhisperModel

    tries = {'cpu': [('cpu', 'int8')], 'cuda': [('cuda', 'float16')]}.get(want, [('cuda', 'float16'), ('cpu', 'int8')])
    last = 'nenhuma tentativa'
    for device, compute in tries:
        try:
            say(stage='load', device=device)
            model = WhisperModel(model_name, device=device, compute_type=compute)
            segments, info = model.transcribe(
                audio, language='pt', beam_size=5, vad_filter=True,
                vad_parameters={'min_silence_duration_ms': 500},
            )
            say(stage='run', device=device, d=round(info.duration, 1))
            result = []
            for s in segments:
                text = s.text.strip()
                if text:
                    result.append({'s': round(s.start, 2), 'e': round(s.end, 2), 't': text})
                say(p=round(s.end, 1), d=round(info.duration, 1))
            with open(out, 'w', encoding='utf-8') as f:
                json.dump({'segments': result, 'device': device, 'model': model_name, 'duration': info.duration}, f, ensure_ascii=False)
            say(stage='done', device=device)
            return 0
        except Exception as e:  # the GPU libraries missing, out of memory...: try the next way
            last = f'{device}: {type(e).__name__}: {e}'
            say(stage='fail', device=device, error=str(e)[:400])
    print(last, file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
