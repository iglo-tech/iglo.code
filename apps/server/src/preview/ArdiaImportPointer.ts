import * as NodeModule from "node:module";

const requireForFfi = NodeModule.createRequire(import.meta.url);

// Ardia ignores synthetic SendEvent clicks. Check which window actually owns the
// pointer and issue both XTEST events under one X server grab, with no async gap.
export function clickImportDialog(display: string, window: number, x: number, y: number) {
  const ffi = requireForFfi("koffi") as typeof import("koffi");
  const xcb = ffi.load("libxcb.so.1");
  const xtest = ffi.load("libxcb-xtest.so.0");
  const free = ffi.load("libc.so.6").func("void free(void*)");
  const connect = xcb.func("void* xcb_connect(const char*,void*)");
  const disconnect = xcb.func("void xcb_disconnect(void*)");
  const grab = xcb.func("uint32_t xcb_grab_server(void*)");
  const ungrab = xcb.func("uint32_t xcb_ungrab_server(void*)");
  const query = xcb.func("uint32_t xcb_query_pointer(void*,uint32_t)");
  const reply = xcb.func("void* xcb_query_pointer_reply(void*,uint32_t,void*)");
  const input = xtest.func(
    "uint32_t xcb_test_fake_input(void*,uint8_t,uint8_t,uint32_t,uint32_t,int16_t,int16_t,uint8_t)",
  );
  const flush = xcb.func("int xcb_flush(void*)");
  const connection: unknown = connect(display, null);
  if (!connection) throw new Error("Missing X display");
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
    flush(connection);
    disconnect(connection);
  }
}
