/** The market section in outline, so nothing moves when its numbers arrive. */
export function CardMarketSkeleton() {
  return (
    <>
      <section className="sheet mx-sheet mo" aria-hidden="true">
        <div className="mo-lead">
          <div>
            <span className="mx-skeleton-bar block w-20" />
            <span className="mx-skeleton-bar mx-skeleton-bar--lg mt-3 block w-44" />
            <span className="mx-skeleton-bar mt-3 block w-56 max-w-full" />
          </div>
        </div>
        <div className="mo-groups">
          <div className="mo-group">
            <span className="mx-skeleton-bar block w-24" />
            <div className="mo-tiles">
              {[0, 1, 2, 3, 4, 5].map((tile) => (
                <span key={tile} className="mo-tile mo-tile--pending" />
              ))}
            </div>
          </div>
        </div>
      </section>
      <div className="mx-pair" aria-hidden="true">
        <section className="sheet mx-sheet mx-chart">
          <header className="sheet-band">
            <h2 className="sheet-band-title">Price chart</h2>
          </header>
          <div className="mx-chart-body">
            <div className="mx-plot" />
          </div>
        </section>
        <section className="sheet mx-sheet mc">
          <header className="sheet-band">
            <h2 className="sheet-band-title">Compare prices</h2>
          </header>
          <div className="mc-quotes">
            {[0, 1, 2].map((row) => (
              <div key={row} className="mc-quote">
                <span className="mx-skeleton-bar w-32" />
                <span className="mx-skeleton-bar w-20" />
              </div>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}
