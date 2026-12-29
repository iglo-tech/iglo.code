import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

class PeerUploadError extends Schema.TaggedError<PeerUploadError>()("PeerUploadError", {
  message: Schema.String,
}) {}

// The signed path authorizes the POST. Keep the bytes on the verified link origin.
export const uploadPeerAttachment = Effect.fn("uploadPeerAttachment")(function* (
  httpClient: HttpClient.HttpClient,
  origin: string,
  relativeUrl: string,
  bytes: Uint8Array,
  mimeType: string,
) {
  const response = yield* httpClient
    .execute(
      HttpClientRequest.post(origin + relativeUrl).pipe(
        HttpClientRequest.setBody(HttpBody.uint8Array(bytes, mimeType)),
      ),
    )
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- the request error contains the signed upload URL
          new PeerUploadError({ message: "The linked environment stopped answering mid-upload." }),
      ),
    );
  if (response.status !== 204) {
    const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
    return yield* new PeerUploadError({
      message: `The linked environment refused the upload (HTTP ${response.status})${
        detail === "" ? "." : `: ${detail.slice(0, 300)}`
      }`,
    });
  }
});
