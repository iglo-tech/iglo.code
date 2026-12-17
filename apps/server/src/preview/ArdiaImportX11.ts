import * as NodeModule from "node:module";

// Bun compiles import.meta.url into /$bunfs. The launcher ships native modules next to the executable.
export const importModuleBase = (url: string, executable: string) =>
  url.startsWith("file:///$bunfs/") ? executable : url;
const requireForFfi = NodeModule.createRequire(importModuleBase(import.meta.url, process.execPath));

function withDisplay<T>(
  display: string,
  operation: (
    ffi: typeof import("koffi"),
    xcb: import("koffi").LibraryHandle,
    connection: unknown,
    free: (address: unknown) => void,
  ) => T,
) {
  const ffi = requireForFfi("koffi") as typeof import("koffi");
  const xcb = ffi.load("libxcb.so.1");
  const free = ffi.load("libc.so.6").func("void free(void*)");
  const connect = xcb.func("void* xcb_connect(const char*,void*)");
  const disconnect = xcb.func("void xcb_disconnect(void*)");
  const flush = xcb.func("int xcb_flush(void*)");
  const connection: unknown = connect(display, null);
  if (!connection) throw new Error("Missing X display");
  try {
    return operation(ffi, xcb, connection, free);
  } finally {
    flush(connection);
    disconnect(connection);
  }
}

export function importCloseEvent(window: number, protocols: number, deleteWindow: number) {
  const event = Buffer.alloc(32);
  event[0] = 33; // XCB_CLIENT_MESSAGE
  event[1] = 32;
  event.writeUInt32LE(window, 4);
  event.writeUInt32LE(protocols, 8);
  event.writeUInt32LE(deleteWindow, 12);
  return event;
}

// Escape can destroy the dialog on keydown before xdotool sends keyup.
// WM_DELETE_WINDOW targets only the importer and leaves the X keyboard alone.
export function closeImportDialog(display: string, window: number) {
  withDisplay(display, (ffi, xcb, connection, free) => {
    const intern = xcb.func("uint32_t xcb_intern_atom(void*,uint8_t,uint16_t,const char*)");
    const reply = xcb.func("void* xcb_intern_atom_reply(void*,uint32_t,void*)");
    const send = xcb.func(
      "uint32_t xcb_send_event_checked(void*,uint8_t,uint32_t,uint32_t,const void*)",
    );
    const check = xcb.func("void* xcb_request_check(void*,uint32_t)");
    const atom = (name: string) => {
      const data: unknown = reply(connection, intern(connection, 1, name.length, name), null);
      if (!data) throw new Error("Missing X11 atom");
      try {
        const id = ffi.decode(data, 8, "uint32_t") as number;
        if (!id) throw new Error("Missing X11 atom");
        return id;
      } finally {
        free(data);
      }
    };
    const event = importCloseEvent(window, atom("WM_PROTOCOLS"), atom("WM_DELETE_WINDOW"));
    const error: unknown = check(connection, send(connection, 0, window, 0, event));
    if (error) {
      free(error);
      throw new Error("Could not close the Ardia importer");
    }
  });
}

// Ardia ignores synthetic SendEvent clicks. Check which window actually owns the
// pointer and issue both XTEST events under one X server grab, with no async gap.
export function clickImportDialog(display: string, window: number, x: number, y: number) {
  return withDisplay(display, (ffi, xcb, connection, free) => {
    const xtest = ffi.load("libxcb-xtest.so.0");
    const grab = xcb.func("uint32_t xcb_grab_server(void*)");
    const ungrab = xcb.func("uint32_t xcb_ungrab_server(void*)");
    const query = xcb.func("uint32_t xcb_query_pointer(void*,uint32_t)");
    const reply = xcb.func("void* xcb_query_pointer_reply(void*,uint32_t,void*)");
    const input = xtest.func(
      "uint32_t xcb_test_fake_input(void*,uint8_t,uint8_t,uint32_t,uint32_t,int16_t,int16_t,uint8_t)",
    );
    const pointer = (id: number) => {
      const data: unknown = reply(connection, query(connection, id), null);
      if (!data) throw new Error("Window closed");
      try {
        return {
          root: ffi.decode(data, 8, "uint32_t") as number,
          child: ffi.decode(data, 12, "uint32_t") as number,
          x: ffi.decode(data, 20, "int16_t") as number,
          y: ffi.decode(data, 22, "int16_t") as number,
        };
      } finally {
        free(data);
      }
    };
    try {
      grab(connection);
      const p = pointer(window);
      if (p.x !== x || p.y !== y || pointer(p.root).child !== window) return false;
      input(connection, 4, 1, 0, 0, 0, 0, 0);
      input(connection, 5, 1, 0, 0, 0, 0, 0);
      pointer(p.root);
      return true;
    } finally {
      ungrab(connection);
    }
  });
}
