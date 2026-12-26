import { MAP_SCHEME, loadMapResource } from "./map-source.js";
import { mapWorkerSource } from "./map-worker.generated.js";
let workerUrl;
async function loadMapLibre() {
  const module = await import("maplibre-gl");
  const lib = "Map" in module ? module : module.default;
  if (lib.setWorkerUrl && typeof Blob !== "undefined" && typeof URL.createObjectURL === "function") {
    workerUrl ??= URL.createObjectURL(new Blob([mapWorkerSource], { type: "text/javascript" }));
    lib.setWorkerUrl(workerUrl);
  }
  lib.addProtocol?.(MAP_SCHEME, loadMapResource);
  return lib;
}
export {
  loadMapLibre
};
