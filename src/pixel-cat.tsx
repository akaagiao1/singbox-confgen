/**
 * The pixel cow cat: black patches, a white blaze and chest, yellow-green eyes and a pink nose.
 * Drawn on a 32×32 grid with crisp edges so it stays pixel-sharp at any size.
 */
export function PixelCat(props: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" shapeRendering="crispEdges" aria-hidden className={props.className}>
      {/* Tail, raised on the right. */}
      <path fill="#20242a" d="M25 12h5v13h-2v2h-4v-3h2v-9h-1z" />
      <path fill="#3a4048" d="M27 14h2v9h-2z" />
      <path fill="#20242a" d="M5 1h5v2h2v4H5zM18 5h2V3h2V1h5v6h-9z" />
      <path fill="#f2a7ad" d="M7 3h2v3H7zM21 3h2v3h-2z" />
      <path fill="#20242a" d="M4 7h22v3h1v8h-2v2H5v-2H3v-8h1zM6 20h18v8h-2v3h-6v-3h-2v3H8v-3H6z" />
      <path fill="#fffdf7" d="M14 8h2v6h4v6H10v-6h4zM11 20h8v8h-8z" />
      <path fill="#e8e4da" d="M10 20h10v2H10zM8 28h6v3H8zM16 28h6v3h-6z" />
      <path fill="#d8dc7a" d="M7 11h4v5H7zM19 11h4v5h-4z" />
      <path fill="#20242a" d="M8 11h2v4H8zM20 11h2v4h-2z" />
      <path fill="#f2a7ad" d="M14 16h2v1h-1v1h-1z" />
    </svg>
  );
}
