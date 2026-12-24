import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

/** Serves bare git repos under `root` over dumb HTTP for clone tests. */
export const serveGitRoot = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const app = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rel = decodeURIComponent(request.url.split("?")[0] ?? "/").replace(/^\/+/, "");
      const target = path.resolve(root, rel);
      const relativeTarget = path.relative(root, target);
      if (
        relativeTarget === "" ||
        relativeTarget === ".." ||
        relativeTarget.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeTarget)
      ) {
        return HttpServerResponse.empty({ status: 404 });
      }
      const bytes = yield* fileSystem.readFile(target).pipe(Effect.option);
      return bytes._tag === "None"
        ? HttpServerResponse.empty({ status: 404 })
        : HttpServerResponse.uint8Array(bytes.value, { status: 200 });
    });
    const ctx = yield* HttpServer.serve(app).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.fresh,
      Layer.build,
    );
    const address = Context.get(ctx, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    return `http://127.0.0.1:${address.port}`;
  });
