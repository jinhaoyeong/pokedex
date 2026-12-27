"use client";

import { useState } from "react";

import {
  POPULATION_GRADER_FILTERS,
  aggregatePopulationGrades,
  getFilteredPopulationTotal,
  sortPopulationGradesDesc,
  type PopulationGraderFilter,
} from "@/lib/population-grade-filter";
import { usesEnglishParallelPsaPopulation } from "@/lib/psa-population-attribution";
import type { TcgCard } from "@/types/pokemon";

const FILTER_NAMES: Record<PopulationGraderFilter, string> = { all: "All", psa: "PSA", cgc: "CGC" };

/**
 * Counts that must not be mistaken for a grader's own census of this print, so
 * they cannot sit on the grade tiles: copies people hold here, the English
 * release's count, or PSA and CGC added together.
 */
export function CardPopulationSheet({ card }: { card: TcgCard }) {
  const [filter, setFilter] = useState<PopulationGraderFilter>("all");
  const census = card.psaPopulation;
  const isCollection = census.populationKind === "collection";
  const isEnglish = usesEnglishParallelPsaPopulation(census);
  // Every row keeps the name it was published under, such as "PSA+CGC 10".
  const grades =
    filter === "all"
      ? sortPopulationGradesDesc(census.grades)
      : aggregatePopulationGrades(census.grades, filter);
  const total = getFilteredPopulationTotal(census.grades, filter, census.totalCertified);
  const filters = POPULATION_GRADER_FILTERS.filter(
    (option) => option === "all" || aggregatePopulationGrades(census.grades, option).length,
  );

  return (
    <section className="sheet mx-sheet" aria-label="Population">
      <header className="sheet-band">
        <h2 className="sheet-band-title">
          {isCollection
            ? "PokePokedex collection census"
            : isEnglish
              ? "English release population"
              : "Combined population"}
        </h2>
        {filters.length > 2 ? (
          <div className="band-tools">
            <div className="band-seg" role="group" aria-label="Population grader filter">
              {filters.map((option) => (
                <button
                  key={option}
                  type="button"
                  className="band-seg-btn"
                  aria-pressed={filter === option}
                  onClick={() => setFilter(option)}
                >
                  {FILTER_NAMES[option]}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </header>
      <div className="mx-pop-lead">
        {typeof total === "number" ? (
          <div>
            <p className="mx-label">{isCollection ? "Copies observed" : "Total"}</p>
            <p className="mx-figure">{total.toLocaleString("en-US")}</p>
          </div>
        ) : null}
        <p className="mx-note">
          {census.warning ??
            (isCollection
              ? "Copies people keep in this app. This is not an official count of cards graded."
              : isEnglish
                ? "Counted on the English release, because very few Japanese copies are graded by PSA."
                : "PSA and CGC counts added together.")}{" "}
          Source: {census.source || "Unknown"}.
        </p>
      </div>
      {grades.length ? (
        <div className="mx-pop-grades">
          {grades.map((row) => (
            <div key={row.grade} className="mx-pop-cell">
              <span className="mx-pop-grade">{row.grade}</span>
              <span className="mx-pop-count">
                {typeof row.count === "number" ? row.count.toLocaleString("en-US") : "No data"}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
