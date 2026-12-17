/**
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useEffect, useCallback, useMemo } from "react";
import Header from "./Header";
import FilterPanel from "./FilterPanel";
import type { SearchParams } from "../App";
import FlightList from "./FlightList";
import AppliedFilters from "./AppliedFilters";
import type { Flight } from "../data/flights";
import { getFlights } from "../data/flightService";
import "../App.css";

interface Filters {
  stops: number[];
  airlines: string[];
  origins: string[];
  destinations: string[];
  minPrice: number;
  maxPrice: number;
  departureTime: number[];
  arrivalTime: number[];
  flightIds: number[];
}

interface FlightResultsProps {
  searchParams: SearchParams;
  setSearchParams: (params: Partial<SearchParams>) => void;
}

export default function FlightResults({
  searchParams,
}: FlightResultsProps) {
  const routeFlights = useMemo(
    () => getFlights(searchParams.origin, searchParams.destination),
    [searchParams.origin, searchParams.destination],
  );

  const maxPriceBound = useMemo(
    () => Math.max(...routeFlights.map((f) => f.price), 1000),
    [routeFlights],
  );

  const [filteredFlights, setFilteredFlights] = useState<Flight[]>(routeFlights);
  const [filters, setFilters] = useState<Filters>({
    stops: [],
    airlines: [],
    origins: [],
    destinations: [],
    minPrice: 0,
    maxPrice: maxPriceBound,
    departureTime: [0, 1439],
    arrivalTime: [0, 1439],
    flightIds: [],
  });

  const handleFilterChange = useCallback((newFilters: Partial<Filters>) => {
    setFilters((prevFilters) => ({ ...prevFilters, ...newFilters }));
  }, []);

  // Reset filters when the searched route changes
  useEffect(() => {
    setFilters({
      stops: [],
      airlines: [],
      origins: [],
      destinations: [],
      minPrice: 0,
      maxPrice: maxPriceBound,
      departureTime: [0, 1439],
      arrivalTime: [0, 1439],
      flightIds: [],
    });
  }, [maxPriceBound]);

  useEffect(() => {
    let updatedFlights = [...routeFlights];

    if (filters.stops.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.stops.includes(flight.stops),
      );
    }

    if (filters.airlines.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.airlines.includes(flight.airlineCode),
      );
    }

    if (filters.origins.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.origins.includes(flight.origin),
      );
    }

    if (filters.destinations.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.destinations.includes(flight.destination),
      );
    }

    if (filters.flightIds.length > 0) {
      updatedFlights = updatedFlights.filter((flight) =>
        filters.flightIds.includes(flight.id),
      );
    }

    updatedFlights = updatedFlights.filter(
      (flight) =>
        flight.price >= filters.minPrice && flight.price <= filters.maxPrice,
    );

    const departureTimeInMinutes = (time: string) => {
      const [hours, minutes] = time.split(":").map(Number);
      return hours * 60 + minutes;
    };

    updatedFlights = updatedFlights.filter(
      (flight) =>
        departureTimeInMinutes(flight.departureTime) >=
          filters.departureTime[0] &&
        departureTimeInMinutes(flight.departureTime) <=
          filters.departureTime[1],
    );

    updatedFlights = updatedFlights.filter(
      (flight) =>
        departureTimeInMinutes(flight.arrivalTime) >= filters.arrivalTime[0] &&
        departureTimeInMinutes(flight.arrivalTime) <= filters.arrivalTime[1],
    );

    setFilteredFlights(updatedFlights);
  }, [routeFlights, filters]);

  return (
    <div className="app">
      <Header searchParams={searchParams} />
      <main className="app-main">
        <FilterPanel
          flights={routeFlights}
          maxPriceBound={maxPriceBound}
          filters={filters}
          onFilterChange={handleFilterChange}
        />
        <div className="results-container">
          <AppliedFilters
            filters={filters}
            maxPriceBound={maxPriceBound}
            onFilterChange={handleFilterChange}
          />
          <FlightList
            flights={filteredFlights}
            tripType={searchParams.tripType}
            origin={searchParams.origin}
            destination={searchParams.destination}
          />
        </div>
      </main>
    </div>
  );
}
