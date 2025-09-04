import React, { useEffect, useRef } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { FitAddon } from '@xterm/addon-fit';


type Props = { sessionId: string };

export default function Terminal({ sessionId }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm>();
  const termIdRef = useRef<string>("");

  useEffect(() => {
    const term = new XTerm({
      convertEol: false,
      fontFamily: 'ui-monospace, monospace',
      fontSize: 13,
      cursorBlink: true,
      disableStdin: false,               // <-- aseguramos entrada habilitada
      allowTransparency: false,
      scrollback: 2000,
    });
    termRef.current = term;

    const fitAddon = new FitAddon();
term.loadAddon(fitAddon);

    // Monta y FOCO agresivo
    term.open(hostRef.current!);
    fitAddon.fit(); 
    setTimeout(() => term.focus(), 0);
    hostRef.current!.focus();

    // Debug de foco/teclado
    term.attachCustomKeyEventHandler((ev) => {
      // si esto no aparece, entonces NO llega el teclado a xterm
      console.debug('[xterm key]', ev.type, ev.key, { ctrl: ev.ctrlKey, alt: ev.altKey, meta: ev.metaKey });
      return true; // no bloquear
    });

    // Eventos / resize / data
    let unlistenData: (() => void) | null = null;
    let unlistenClosed: (() => void) | null = null;
    let resizeObs: ResizeObserver | null = null;

    (async () => {
      try {
        const termId = await invoke<string>('start_terminal', {
          sessionId,
          cols: term.cols,
          rows: term.rows,
        });
        termIdRef.current = termId;
        

        unlistenData = await listen<string>(`term:data:${termId}`, (e) => {
          term.write(e.payload);
        });
        unlistenClosed = await listen<string>(`term:closed:${termId}`, () => {
          term.write('\r\n*** Terminal cerrada ***\r\n');
        });

        resizeObs = new ResizeObserver(() => {
          fitAddon.fit();
          invoke('resize_terminal', { termId, cols: term.cols, rows: term.rows }).catch((err) => {
            console.error('[resize_terminal error]', err);
          });
        });
        resizeObs.observe(hostRef.current!);

        term.onData((d) => {
          // si esto no loguea, xterm no está recibiendo teclado
          // si loguea pero no ves [write_terminal ok], está fallando invoke
          console.debug('[xterm data]', JSON.stringify(d));
          invoke('write_terminal', { termId, data: d })
            .then(() => {
              // console.debug('[write_terminal ok]');
            })
            .catch((err) => {
              console.error('[write_terminal error]', err);
            });
        });
      } catch (err) {
        console.error('[start_terminal error]', err);
        term.write('\r\n*** Error iniciando terminal ***\r\n');
      }
    })();

    // Limpieza
    return () => {
      try { unlistenData?.(); unlistenClosed?.(); } catch {}
      try { resizeObs?.disconnect(); } catch {}
      try { if (termIdRef.current) invoke('close_terminal', { termId: termIdRef.current }); } catch {}
      term.dispose();
    };
  }, [sessionId]);

  return (
    <div
      ref={hostRef}
      tabIndex={0}                         // imprescindible para foco
      onClick={() => termRef.current?.focus()}
      onMouseDown={() => termRef.current?.focus()}
      className='terminal'
    />
  );
}
