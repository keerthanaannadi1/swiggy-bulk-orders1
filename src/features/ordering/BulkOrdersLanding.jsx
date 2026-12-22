/**
 * BulkOrdersLanding — /bulk-orders
 *
 * Implements:
 *  Phase 2 — Restaurant filters (All / Veg / Pure Veg / Highest Rated / Fastest / Best Discount)
 *  Phase 3 — Customer location selector + delivery ETA on every card (from Swiggy MCP)
 *  Phase 5 — Sorting (Relevance / Highest Rated / Fastest / Best Discount / A–Z)
 *           + Pagination (Load More using MCP offset)
 *
 * Data flow:
 *   LocationContext (lat/lng) → useRestaurants hook → /api/mcp/search-restaurants
 *   → normaliseMcpRestaurant → filter → sort → RestaurantCard list
 *
 * ETA source: Swiggy MCP already returns deliveryTimeRange and deliveryTimeMinutes
 * computed against the submitted lat/lng — no external routing API needed.
 *
 * Veg classification: uses MCP `veg` boolean field.
 *   veg === true  → pure-veg restaurant
 *   veg absent/false → serves non-veg (may also offer veg items)
 *   We do NOT infer veg status from restaurant names.
 */
import React, { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Users, ChevronLeft, Star, Clock, Loader,
  Tag, AlertCircle, RefreshCw, MapPin, Navigation,
} from 'lucide-react'
import { restaurants as DEMO_RESTAURANTS } from '../../data/restaurants'
import { RESTAURANT_DISCOUNTS, DEFAULT_DISCOUNT_SLAB } from '../../context/CartContext'
import { useDeliveryLocation } from '../../context/LocationContext'
import AssistantPanel from '../assistant/AssistantPanel'
import './BulkOrdersLanding.css'

const PAGE_SIZE = 10

// ─── Normalise MCP restaurant → card shape ────────────────────────────────────
function normaliseMcpRestaurant(r) {
  return {
    id:                 r.id,
    name:               r.name,
    cuisine:            Array.isArray(r.cuisines) ? r.cuisines.slice(0, 3).join(', ') : (r.cuisines || ''),
    cuisinesRaw:        Array.isArray(r.cuisines) ? r.cuisines : [],
    rating:             r.avgRating ? Number(r.avgRating).toFixed(1) : null,
    avgRating:          r.avgRating ? Number(r.avgRating) : null,
    // ETA from Swiggy — location-specific, computed by Swiggy for the searched lat/lng
    deliveryTime:       r.deliveryTimeRange || (r.deliveryTimeMinutes ? `${r.deliveryTimeMinutes} min` : ''),
    deliveryTimeRange:  r.deliveryTimeRange || '',
    deliveryTimeMinutes: r.deliveryTimeMinutes || null,  // numeric minutes for sorting/filtering
    distanceKm:         r.distanceKm != null ? Number(r.distanceKm) : null,
    areaName:           r.areaName    || '',
    image:              r.imageUrl    || '',
    imageUrl:           r.imageUrl    || '',
    minPeople:          10,
    maxPeople:          50,
    isLive:             true,
    availabilityStatus: r.availabilityStatus || 'OPEN',
    costForTwo:         r.costForTwo  || '',
    totalRatings:       r.totalRatings || '',
    freeDelivery:       r.freeDelivery || '',
    // Veg classification — from MCP `veg` field only, never guessed from name
    isPureVeg:          r.veg === true,
    isVegClassified:    r.veg === true,
    vegStatus:          r.veg === true ? 'pure-veg' : 'unknown',
  }
}

// ─── Custom hook: fetch live restaurants with pagination ──────────────────────
function useRestaurants(location) {
  const [allRestaurants, setAllRestaurants] = useState([])
  const [loading, setLoading]               = useState(true)
  const [loadingMore, setLoadingMore]       = useState(false)
  const [error, setError]                   = useState(null)
  const [isLive, setIsLive]                 = useState(false)
  const [totalAvailable, setTotalAvailable] = useState(0)
  const [currentOffset, setCurrentOffset]  = useState(0)
  const [hasMore, setHasMore]              = useState(false)

  async function fetchPage(lat, lng, offset, signal) {
    // Only attach the AbortSignal on browsers that fully support it.
    // Older browsers (some mobile webviews) throw on an unrecognised signal
    // property instead of ignoring it, which surfaces as a confusing parse error.
    const fetchOptions = {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ query: 'restaurant', lat, lng, offset }),
    }
    if (signal && typeof signal.addEventListener === 'function') {
      fetchOptions.signal = signal
    }
    const res = await fetch((import.meta.env.VITE_API_BASE || '') + '/api/mcp/search-restaurants', fetchOptions)

    // Read the body as text first so a parse failure tells us what we actually got
    const text = await res.text()

    // A cancelled/aborted request arrives as an empty body after the signal fires;
    // throw an AbortError so callers can ignore it cleanly.
    if (signal?.aborted) {
      const e = new Error('Request was aborted')
      e.name = 'AbortError'
      throw e
    }

    if (!text) {
      // Empty body — backend restarted mid-request or connection was dropped
      throw new Error(
        `Empty response from server (HTTP ${res.status}). ` +
        'The backend may have restarted. Retrying should resolve this.'
      )
    }

    let json
    try {
      json = JSON.parse(text)
    } catch {
      // Surface the actual body so the developer can see what arrived
      const preview = text.slice(0, 200)
      throw new Error(
        `Server returned non-JSON (HTTP ${res.status}): ${preview}`
      )
    }

    if (res.status === 401 || json.error?.includes('NOT_AUTHENTICATED')) {
      return { type: 'auth' }
    }
    if (!json.success) return { type: 'error', message: json.error || 'Failed to load restaurants' }

    const raw = json.data?.restaurants || []
    const normalised = raw
      .filter(r => r.availabilityStatus === 'OPEN' || !r.availabilityStatus)
      .map(normaliseMcpRestaurant)

    return {
      type:        'success',
      restaurants: normalised,
      total:       json.data?.totalRestaurants || 0,
      hasMore:     json.data?.hasMore ?? (normalised.length === PAGE_SIZE),
    }
  }

  const fetchRestaurants = useCallback(async (signal) => {
    setLoading(true)
    setError(null)
    setCurrentOffset(0)
    try {
      const result = await fetchPage(location.lat, location.lng, 0, signal)
      if (result.type === 'auth') {
        setAllRestaurants(DEMO_RESTAURANTS.map(r => ({ ...r, isLive: false, isPureVeg: false, isVegClassified: false, vegStatus: 'unknown', deliveryTimeMinutes: null })))
        setIsLive(false)
        setError('auth')
      } else if (result.type === 'error') {
        setAllRestaurants(DEMO_RESTAURANTS.map(r => ({ ...r, isLive: false, isPureVeg: false, isVegClassified: false, vegStatus: 'unknown', deliveryTimeMinutes: null })))
        setIsLive(false)
        setError(result.message)
      } else {
        setAllRestaurants(result.restaurants)
        setIsLive(true)
        setTotalAvailable(result.total)
        setHasMore(result.hasMore)
        setCurrentOffset(0)
      }
    } catch (err) {
      // Ignore cleanly — this request was superseded by a newer one
      if (err.name === 'AbortError') return
      setAllRestaurants(DEMO_RESTAURANTS.map(r => ({ ...r, isLive: false, isPureVeg: false, isVegClassified: false, vegStatus: 'unknown', deliveryTimeMinutes: null })))
      setIsLive(false)
      setError(err.message || 'Network error')
    } finally {
      // Only clear the loading flag if this request was not aborted
      if (!signal?.aborted) setLoading(false)
    }
  }, [location.lat, location.lng])

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore) return
    setLoadingMore(true)
    const nextOffset = currentOffset + PAGE_SIZE
    try {
      const result = await fetchPage(location.lat, location.lng, nextOffset)
      if (result.type === 'success') {
        setAllRestaurants(prev => {
          const existingIds = new Set(prev.map(r => String(r.id)))
          const newOnes = result.restaurants.filter(r => !existingIds.has(String(r.id)))
          return [...prev, ...newOnes]
        })
        setCurrentOffset(nextOffset)
        setHasMore(result.hasMore)
        setTotalAvailable(result.total)
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        console.warn('[loadMore] failed:', err.message)
      }
    }
    finally { setLoadingMore(false) }
  }, [location.lat, location.lng, currentOffset, hasMore, loadingMore])

  useEffect(() => {
    const controller = new AbortController()
    fetchRestaurants(controller.signal)
    // Cancel the in-flight request if the component unmounts or location changes.
    // This prevents React StrictMode's double-invoke from leaving a stale request
    // that updates state after a newer request has already resolved.
    return () => controller.abort()
  }, [fetchRestaurants])

  return { restaurants: allRestaurants, loading, loadingMore, error, isLive, totalAvailable, hasMore, refetch: fetchRestaurants, loadMore }
}

// ─── Filter logic ─────────────────────────────────────────────────────────────
function applyFilter(list, filter) {
  if (filter === 'veg')      return list.filter(r => r.isVegClassified)
  if (filter === 'pure-veg') return list.filter(r => r.isPureVeg)
  return list  // 'all' — no filtering
}

// ─── Sort logic ───────────────────────────────────────────────────────────────
function applySort(list, sort) {
  const sorted = [...list]
  if (sort === 'rated') {
    return sorted.sort((a, b) => (b.avgRating || 0) - (a.avgRating || 0))
  }
  if (sort === 'fastest') {
    // Restaurants without ETA go to the end
    return sorted.sort((a, b) => {
      const ta = a.deliveryTimeMinutes ?? 9999
      const tb = b.deliveryTimeMinutes ?? 9999
      return ta - tb
    })
  }
  if (sort === 'best-discount') {
    return sorted.sort((a, b) => {
      const sa = RESTAURANT_DISCOUNTS[a.id] || DEFAULT_DISCOUNT_SLAB
      const sb = RESTAURANT_DISCOUNTS[b.id] || DEFAULT_DISCOUNT_SLAB
      return sb.slab30to50 - sa.slab30to50
    })
  }
  if (sort === 'name-az') {
    return sorted.sort((a, b) => a.name.localeCompare(b.name))
  }
  return sorted  // 'default' — Swiggy order
}

/* ── Location picker ─────────────────────────────────────────────────────── */
function LocationPicker() {
  const { location, requesting, requestGeolocation, resetToDefault } = useDeliveryLocation()
  const [geoError, setGeoError] = useState(null)

  async function handleDetect() {
    setGeoError(null)
    try {
      await requestGeolocation()
    } catch {
      setGeoError('Location access denied. Showing default location.')
    }
  }

  return (
    <div className="location-picker">
      <div className="location-picker__row">
        <MapPin size={15} color="#FC8019" style={{ flexShrink: 0 }} />
        <div className="location-picker__info">
          <span className="location-picker__label">Delivering to</span>
          <span className="location-picker__value">{location.label}</span>
          {location.source === 'default' && (
            <span className="location-picker__default-note">Default location · change for accurate ETAs</span>
          )}
        </div>
        <div className="location-picker__actions">
          {requesting ? (
            <span className="location-picker__detecting">
              <Loader size={12} className="swiggy-connect__spinner" /> Detecting…
            </span>
          ) : (
            <button className="location-picker__btn" onClick={handleDetect} title="Detect my location">
              <Navigation size={11} /> Detect
            </button>
          )}
        </div>
      </div>
      {geoError && <p className="location-picker__error">{geoError}</p>}
      {location.source === 'browser' && (
        <div className="location-picker__source-note">
          📡 Using GPS location ·{' '}
          <button className="location-picker__reset" onClick={resetToDefault}>Reset</button>
        </div>
      )}
    </div>
  )
}

/* ── Filter bar ──────────────────────────────────────────────────────────── */
const FILTER_OPTIONS = [
  { id: 'all',          label: 'All Restaurants' },
  { id: 'veg',          label: '🟢 Veg' },
  { id: 'pure-veg',     label: '🌿 Pure Veg' },
  { id: 'rated',        label: '⭐ Highest Rated' },
  { id: 'fastest',      label: '⚡ Fastest Delivery' },
  { id: 'best-discount', label: '🏷️ Best Bulk Offers' },
]

function FilterBar({ active, onChange }) {
  return (
    <div className="filter-bar" role="group" aria-label="Restaurant filters">
      {FILTER_OPTIONS.map(f => (
        <button
          key={f.id}
          className={`filter-chip${active === f.id ? ' filter-chip--active' : ''}`}
          onClick={() => onChange(f.id)}
          aria-pressed={active === f.id}
        >
          {f.label}
        </button>
      ))}
    </div>
  )
}

/* ── Sort bar ────────────────────────────────────────────────────────────── */
const SORT_OPTIONS = [
  { id: 'default',      label: 'Relevance' },
  { id: 'rated',        label: '⭐ Highest Rated' },
  { id: 'fastest',      label: '⚡ Fastest Delivery' },
  { id: 'best-discount', label: '🏷️ Best Discount' },
  { id: 'name-az',      label: 'A–Z' },
]

function SortBar({ active, onChange }) {
  return (
    <div className="sort-bar">
      <span className="sort-bar__label">Sort:</span>
      {SORT_OPTIONS.map(s => (
        <button
          key={s.id}
          className={`sort-chip${active === s.id ? ' sort-chip--active' : ''}`}
          onClick={() => onChange(s.id)}
          aria-pressed={active === s.id}
        >
          {s.label}
        </button>
      ))}
    </div>
  )
}

/* ── Restaurant card ─────────────────────────────────────────────────────── */
function RestaurantCard({ restaurant }) {
  const navigate = useNavigate()
  const slabs      = RESTAURANT_DISCOUNTS[restaurant.id] || DEFAULT_DISCOUNT_SLAB
  const maxDiscount = slabs.slab30to50

  function handleClick() {
    if (restaurant.isLive) {
      navigate(`/menu/${restaurant.id}`, { state: { mcpRestaurant: restaurant } })
    } else {
      navigate(`/menu/${restaurant.id}`)
    }
  }

  return (
    <div
      className="bulk-rest-card"
      onClick={handleClick}
      role="button"
      tabIndex={0}
      onKeyDown={e => e.key === 'Enter' && handleClick()}
    >
      <div className="bulk-rest-card__img-wrap">
        {restaurant.image ? (
          <img src={restaurant.image} alt={restaurant.name} className="bulk-rest-card__img" loading="lazy" />
        ) : (
          <div className="bulk-rest-card__img-placeholder">🍽️</div>
        )}
        {maxDiscount > 0 && (
          <span className="bulk-rest-card__discount-badge">Up to {maxDiscount}% OFF</span>
        )}
        {restaurant.isPureVeg && (
          <span className="bulk-rest-card__veg-badge">🌿 Pure Veg</span>
        )}
        {!restaurant.isLive && (
          <span className="bulk-rest-card__demo-badge">DEMO</span>
        )}
      </div>

      <div className="bulk-rest-card__body">
        <h3 className="bulk-rest-card__name">{restaurant.name}</h3>
        <p className="bulk-rest-card__cuisine">
          {restaurant.cuisine}{restaurant.areaName ? ` · ${restaurant.areaName}` : ''}
        </p>

        {/* ── Delivery ETA row — Swiggy MCP data, location-specific ── */}
        <div className="bulk-rest-card__eta-row">
          {restaurant.distanceKm != null && (
            <span className="bulk-rest-card__distance">
              <MapPin size={11} /> {restaurant.distanceKm} km
            </span>
          )}
          {restaurant.deliveryTime ? (
            <span className="bulk-rest-card__eta">
              <Clock size={11} /> {restaurant.deliveryTime}
            </span>
          ) : (
            <span className="bulk-rest-card__eta-unknown">ETA unavailable</span>
          )}
          {restaurant.freeDelivery && (
            <span className="bulk-rest-card__free-delivery">{restaurant.freeDelivery}</span>
          )}
        </div>

        {/* Bulk discount slab pills */}
        <div className="bulk-rest-card__slabs">
          <span className="bulk-rest-card__slab">10–19: <strong>{slabs.slab10to19}%</strong></span>
          <span className="bulk-rest-card__slab">20–29: <strong>{slabs.slab20to29}%</strong></span>
          <span className="bulk-rest-card__slab bulk-rest-card__slab--top">30–50: <strong>{slabs.slab30to50}%</strong></span>
        </div>

        <div className="bulk-rest-card__meta">
          {restaurant.rating && (
            <>
              <span className="bulk-rest-card__rating">
                <Star size={12} fill="#267E3E" color="#267E3E" />
                {restaurant.rating}
                {restaurant.totalRatings ? ` (${restaurant.totalRatings})` : ''}
              </span>
              <span className="bulk-rest-card__dot-sep">·</span>
            </>
          )}
          <span className="bulk-rest-card__people">
            <Users size={12} /> Up to {restaurant.maxPeople || 50}
          </span>
        </div>
      </div>
    </div>
  )
}

/* ── Restaurant list ─────────────────────────────────────────────────────── */
function RestaurantList({ restaurants, loading, loadingMore, error, isLive, totalAvailable, hasMore, refetch, loadMore, activeFilter }) {
  if (loading) {
    return (
      <div className="bulk-rest-loading">
        <Loader size={22} className="swiggy-connect__spinner" color="#FC8019" />
        <span>Loading live restaurants from Swiggy…</span>
      </div>
    )
  }

  return (
    <>
      {/* Source badge */}
      <div className="bulk-rest-source-bar">
        {isLive ? (
          <>
            <span className="bulk-rest-source-bar__live">● Live Swiggy</span>
            <span className="bulk-rest-source-bar__count">
              Showing {restaurants.length} of {totalAvailable} restaurants
            </span>
          </>
        ) : (
          <span className="bulk-rest-source-bar__demo">◎ Sample Data — connect Swiggy for live restaurants</span>
        )}
      </div>

      {/* Error notices */}
      {error && error !== 'auth' && error !== 'empty' && (
        <div className="bulk-rest-error">
          <AlertCircle size={15} />
          <span>Could not reach live Swiggy data: {error}</span>
          <button className="bulk-rest-error__retry" onClick={refetch}><RefreshCw size={13} /> Retry</button>
        </div>
      )}
      {error === 'auth' && (
        <div className="bulk-rest-error bulk-rest-error--auth">
          <AlertCircle size={15} />
          <span>Swiggy account not connected. Showing demo restaurants.</span>
          <a href={`${import.meta.env.VITE_API_BASE || ''}/auth/start`} className="bulk-rest-error__retry" target="_blank" rel="noreferrer">Connect →</a>
        </div>
      )}
      {error === 'empty' && (
        <div className="bulk-rest-error bulk-rest-error--warn">
          <AlertCircle size={15} />
          <span>No open restaurants found near your location. Showing demo data.</span>
          <button className="bulk-rest-error__retry" onClick={refetch}><RefreshCw size={13} /> Retry</button>
        </div>
      )}

      {/* Empty state after filter */}
      {restaurants.length === 0 && !error && (
        <div className="filter-empty">
          <p className="filter-empty__text">No restaurants match this filter.</p>
          <p style={{ fontSize:'0.78rem', color:'#93959F', marginBottom:12 }}>
            {activeFilter === 'veg' || activeFilter === 'pure-veg'
              ? 'Veg classification requires confirmed data from Swiggy. Only restaurants explicitly marked as Pure Veg are shown.'
              : 'Try a different filter or reset.'}
          </p>
        </div>
      )}

      <div className="bulk-landing__restaurants">
        {restaurants.map(r => <RestaurantCard key={r.id} restaurant={r} />)}
      </div>

      {/* Load More */}
      {isLive && hasMore && restaurants.length > 0 && (
        <button className="bulk-rest-load-more" onClick={loadMore} disabled={loadingMore}>
          {loadingMore
            ? <><Loader size={16} className="swiggy-connect__spinner" /> Loading more…</>
            : `Load More Restaurants (${Math.max(0, totalAvailable - restaurants.length)} more available)`}
        </button>
      )}
      {isLive && !hasMore && restaurants.length > PAGE_SIZE && (
        <div className="bulk-rest-end-note">✓ All {restaurants.length} restaurants loaded</div>
      )}
    </>
  )
}

/* ── Main component ──────────────────────────────────────────────────────── */
export default function BulkOrdersLanding() {
  const navigate = useNavigate()
  const { location } = useDeliveryLocation()
  const { restaurants, loading, loadingMore, error, isLive, totalAvailable, hasMore, refetch, loadMore } = useRestaurants(location)
  const [activeFilter, setActiveFilter] = useState('all')
  const [sortBy, setSortBy]             = useState('default')

  // Apply filter then sort
  const displayList = applySort(applyFilter(restaurants, activeFilter), sortBy)

  // Reset filter to 'all' when switching between filter options that sort (they share sort state)
  function handleFilterChange(f) {
    setActiveFilter(f)
    // If selecting a sort-based filter, also update sortBy to match
    if (f === 'rated')   setSortBy('rated')
    else if (f === 'fastest') setSortBy('fastest')
    else if (f === 'best-discount') setSortBy('best-discount')
    else setSortBy('default')
  }

  return (
    <div className="bulk-landing">
      {/* Header */}
      <div className="bulk-landing__header">
        <button className="bulk-landing__back" onClick={() => navigate('/')} aria-label="Go back">
          <ChevronLeft size={22} color="#fff" />
        </button>
        <div className="bulk-landing__header-text">
          <h1 className="bulk-landing__title">Bulk Orders</h1>
          <p className="bulk-landing__sub">Food for gatherings &amp; events</p>
        </div>
        <div className="bulk-landing__guest-pill">
          <Tag size={13} />
          <span>10–50 people</span>
        </div>
      </div>

      {/* Location picker — Phase 3 */}
      <LocationPicker />

      {/* Hero text */}
      <div className="bulk-landing__hero">
        <p className="bulk-landing__hero-title">Food for everyone. One order.</p>
        <p className="bulk-landing__hero-sub">
          Set the number of people per dish and get automatic bulk discounts.
        </p>
      </div>

      {/* How it works */}
      <div className="bulk-landing__section">
        <div className="bulk-how-it-works">
          <div className="bulk-how-it-works__step">
            <span className="bulk-how-it-works__num">1</span>
            <span>Pick a restaurant</span>
          </div>
          <span className="bulk-how-it-works__arrow">→</span>
          <div className="bulk-how-it-works__step">
            <span className="bulk-how-it-works__num">2</span>
            <span>Select people count per dish</span>
          </div>
          <span className="bulk-how-it-works__arrow">→</span>
          <div className="bulk-how-it-works__step">
            <span className="bulk-how-it-works__num">3</span>
            <span>Discount auto-applied</span>
          </div>
        </div>
      </div>

      {/* Smart Assistant */}
      <div className="bulk-landing__section">
        <h2 className="bulk-landing__section-title">Smart Assistant</h2>
        <p className="bulk-landing__section-sub">
          Describe what you need in plain language and we'll find the right restaurants
        </p>
        <AssistantPanel />
      </div>

      {/* Restaurant listing — Phase 2 (filters) + Phase 5 (sort + pagination) */}
      <div className="bulk-landing__section">
        <h2 className="bulk-landing__section-title">
          {isLive ? 'Restaurants near you' : 'Restaurants for your gathering'}
        </h2>
        <p className="bulk-landing__section-sub">
          {isLive
            ? `${totalAvailable} restaurants available · delivery ETAs from Swiggy for your location`
            : 'All restaurants accept bulk orders for 10–50 people · Discounts shown per slab'}
        </p>

        {/* Filters — Phase 2 */}
        <FilterBar active={activeFilter} onChange={handleFilterChange} />

        {/* Sorting — Phase 5 */}
        <SortBar active={sortBy} onChange={setSortBy} />

        {/* Count */}
        {!loading && displayList.length > 0 && (
          <p style={{ fontSize: '0.78rem', color: '#686b78', marginBottom: 8 }}>
            Showing {displayList.length} restaurant{displayList.length !== 1 ? 's' : ''}
            {activeFilter !== 'all' ? ` · filtered by ${FILTER_OPTIONS.find(f=>f.id===activeFilter)?.label}` : ''}
          </p>
        )}

        <RestaurantList
          restaurants={displayList}
          loading={loading}
          loadingMore={loadingMore}
          error={error}
          isLive={isLive}
          totalAvailable={totalAvailable}
          hasMore={hasMore}
          refetch={refetch}
          loadMore={loadMore}
          activeFilter={activeFilter}
        />
      </div>

      <div style={{ height: 32 }} />
    </div>
  )
}
