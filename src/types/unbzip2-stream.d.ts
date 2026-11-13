declare module "unbzip2-stream" {
  import type { Transform } from "stream";
  function unbzip2Stream(): Transform;
  export = unbzip2Stream;
}
