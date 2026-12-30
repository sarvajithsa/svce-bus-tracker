import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { supabase } from './supabaseClient';
import { BUS_ROUTES } from './routes';
import { Capacitor, registerPlugin } from '@capacitor/core';

const BackgroundGeolocation = registerPlugin('BackgroundGeolocation');

const DRIVER_PIN = '9876'; // Change this to your secret PIN anytime
const SVCE_COORDS = [12.9885, 79.9720];
const LOCK_EXPIRY_MS = 2 * 60 * 1000; // 2 minutes auto-expiry if phone dies
const ACTIVE_BUS_MS = 10 * 60 * 1000; // Show buses updated within last 10 mins
const AVG_SPEED_KMH = 25; // Rough city bus speed for ETA estimate

// Haversine formula to calculate distance in km between two GPS points
function getDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export default function App() {
  const [showSplash, setShowSplash] = useState(true);
  const [showAbout, setShowAbout] = useState(false);

  const [mode, setMode] = useState('student'); // 'student' | 'driver'
  const [sheetOpen, setSheetOpen] = useState(true);
  const [search, setSearch] = useState('');
  const [selectedNo, setSelectedNo] = useState('36A');
  const [showAll, setShowAll] = useState(true);

  const [buses, setBuses] = useState({});
  const [isSharing, setIsSharing] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [status, setStatus] = useState('Live viewer ready');
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [showingMe, setShowingMe] = useState(false);
  const [myCoords, setMyCoords] = useState(null);
  const [nowTick, setNowTick] = useState(Date.now());

  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const busMarkersRef = useRef({});
  const myMarkerRef = useRef(null);
  const myWatchIdRef = useRef(null);

  const shareWatchIdRef = useRef(null);
  const wakeLockRef = useRef(null);
  const sessionIdRef = useRef(null);
  const bgWatcherIdRef = useRef(null);

  // Splash screen auto-hide (2.5s)
  useEffect(() => {
    if (!showSplash) return;
    const timer = setTimeout(() => setShowSplash(false), 2500);
    return () => clearTimeout(timer);
  }, [showSplash]);

  const selectedRoute = useMemo(
    () => BUS_ROUTES.find((r) => r.no === selectedNo) || BUS_ROUTES[0],
    [selectedNo]
  );

  const selectedKey = `Bus #${selectedRoute.no} - ${selectedRoute.name}`;

  const filteredRoutes = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return BUS_ROUTES;
    return BUS_ROUTES.filter(
      (r) =>
        r.no.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        r.start.toLowerCase().includes(q) ||
        r.via.toLowerCase().includes(q)
    );
  }, [search]);

  const formatAgo = (iso) => {
    const secs = Math.max(
      0,
      Math.floor((nowTick - new Date(iso).getTime()) / 1000)
    );
    if (secs < 60) return `${secs}s ago`;
    const mins = Math.floor(secs / 60);
    return `${mins}m ${secs % 60}s ago`;
  };

  // Live 1-second UI clock so "X sec ago" ticks every second (zero API calls)
  useEffect(() => {
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // 1. Initialize Leaflet Map
  useEffect(() => {
    if (mapRef.current) return;

    const map = L.map(mapContainerRef.current, {
      zoomControl: true,
    }).setView(SVCE_COORDS, 12);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);

    // Permanent SVCE Campus Marker
    const svceIcon = L.divIcon({
      html: `<div class="svce-campus-pin">
        <div class="svce-campus-circle">🎓</div>
        <span class="svce-campus-label">SVCE</span>
      </div>`,
      className: '',
      iconSize: [44, 52],
      iconAnchor: [22, 22],
    });
    L.marker(SVCE_COORDS, { icon: svceIcon })
      .addTo(map)
      .bindPopup('<b>SVCE Campus</b><br/>Sriperumbudur');

    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // 2. Fetch all buses initially + Supabase Realtime + 2s live refresh fallback
  useEffect(() => {
    const loadAll = async () => {
      const { data, error } = await supabase.from('bus_locations').select('*');
      if (!error && data) {
        const mapObj = {};
        data.forEach((row) => {
          mapObj[row.route_name] = row;
        });
        setBuses(mapObj);
      }
    };

    loadAll();

    // Refresh every 2 seconds so "Last updated" stays snappy & live
    const intervalId = setInterval(loadAll, 2000);

    // Refresh immediately when returning to the app/tab
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        loadAll();
      }
    };
    document.addEventListener('visibilitychange', onVisible);

    // Keep Supabase Realtime for instant pushes too
    const channel = supabase
      .channel('bus_locations_live')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'bus_locations' },
        (payload) => {
          if (payload.new && payload.new.route_name) {
            setBuses((prev) => ({
              ...prev,
              [payload.new.route_name]: payload.new,
            }));
          }
        }
      )
      .subscribe();

    return () => {
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisible);
      supabase.removeChannel(channel);
    };
  }, []);

  // 3. Render / Update Bus Markers on Map
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const now = Date.now();
    const visibleEntries = Object.values(buses).filter((bus) => {
      if (showAll) {
        return now - new Date(bus.updated_at).getTime() <= ACTIVE_BUS_MS;
      }
      return bus.route_name === selectedKey;
    });

    const visibleNames = new Set(visibleEntries.map((b) => b.route_name));

    Object.keys(busMarkersRef.current).forEach((key) => {
      if (!visibleNames.has(key)) {
        busMarkersRef.current[key].remove();
        delete busMarkersRef.current[key];
      }
    });

    visibleEntries.forEach((bus) => {
      const latLng = [bus.latitude, bus.longitude];
      const timeStr = new Date(bus.updated_at).toLocaleTimeString();
      const popupHtml = `<b>${bus.route_name}</b><br/>Updated: ${timeStr} (${formatAgo(
        bus.updated_at
      )})`;

      if (busMarkersRef.current[bus.route_name]) {
        busMarkersRef.current[bus.route_name]
          .setLatLng(latLng)
          .setPopupContent(popupHtml);
      } else {
        const shortNo = bus.route_name.split(' ')[1]?.replace('#', '') || '';
        const busIcon = L.divIcon({
          html: `<div class="svce-bus-pin">
            <div class="svce-bus-circle">🚌</div>
            <span class="svce-bus-label">#${shortNo}</span>
          </div>`,
          className: '',
          iconSize: [44, 54],
          iconAnchor: [22, 22],
        });
        busMarkersRef.current[bus.route_name] = L.marker(latLng, { icon: busIcon })
          .addTo(map)
          .bindPopup(popupHtml);
      }
    });

    if (!showAll && !isSharing && buses[selectedKey]) {
      const target = buses[selectedKey];
      map.panTo([target.latitude, target.longitude], { animate: true });
    }
  }, [buses, selectedKey, showAll, isSharing, nowTick]);

  // 4. Online / Offline & Call Resume listeners
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      if (isSharing) setStatus('Back online — resuming live GPS...');
    };
    const handleOffline = () => {
      setIsOnline(false);
      setStatus('Offline — waiting to reconnect...');
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && isSharing) {
        requestWakeLock();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [isSharing]);

  // 5. Screen Wake Lock helpers
  const requestWakeLock = async () => {
    try {
      if ('wakeLock' in navigator) {
        wakeLockRef.current = await navigator.wakeLock.request('screen');
        setWakeLockActive(true);
        wakeLockRef.current.addEventListener('release', () => {
          setWakeLockActive(false);
        });
      }
    } catch (err) {
      console.warn('Wake Lock not available:', err.message);
    }
  };

  const releaseWakeLock = async () => {
    if (wakeLockRef.current) {
      await wakeLockRef.current.release();
      wakeLockRef.current = null;
      setWakeLockActive(false);
    }
  };

  // 6. Toggle "Show My Location" (Blue Dot for Receivers)
  const toggleMyLocation = () => {
    if (showingMe) {
      if (myWatchIdRef.current !== null) {
        navigator.geolocation.clearWatch(myWatchIdRef.current);
        myWatchIdRef.current = null;
      }
      if (myMarkerRef.current) {
        myMarkerRef.current.remove();
        myMarkerRef.current = null;
      }
      setMyCoords(null);
      setShowingMe(false);
      return;
    }

    if (!navigator.geolocation) {
      alert('Geolocation is not supported by your browser.');
      return;
    }

    setShowingMe(true);
    myWatchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        setMyCoords([lat, lng]);
        if (!mapRef.current) return;

        if (myMarkerRef.current) {
          myMarkerRef.current.setLatLng([lat, lng]);
        } else {
          myMarkerRef.current = L.circleMarker([lat, lng], {
            radius: 8,
            fillColor: '#2563eb',
            color: '#ffffff',
            weight: 3,
            opacity: 1,
            fillOpacity: 1,
          })
            .addTo(mapRef.current)
            .bindPopup('You are here');
          mapRef.current.panTo([lat, lng], { animate: true });
        }
      },
      (err) => {
        alert(`Location error: ${err.message}`);
        setShowingMe(false);
      },
      { enableHighAccuracy: true, maximumAge: 5000 }
    );
  };

  // 7. Start Sharing (Native Background GPS in APK, Browser GPS on Web)
  const startSharing = async () => {
    if (pinInput.trim() !== DRIVER_PIN) {
      setStatus('Wrong PIN — ask the coordinator for the driver PIN.');
      return;
    }

    const { data: existing } = await supabase
      .from('bus_locations')
      .select('session_id, updated_at')
      .eq('route_name', selectedKey)
      .maybeSingle();

    if (existing && existing.session_id) {
      const ageMs = Date.now() - new Date(existing.updated_at).getTime();
      if (ageMs < LOCK_EXPIRY_MS) {
        setStatus('Already being shared live by another device!');
        return;
      }
    }

    const newSessionId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    sessionIdRef.current = newSessionId;
    setIsSharing(true);
    setStatus(`Starting live share for Route ${selectedRoute.no}...`);

    const pushCoords = async (latitude, longitude) => {
      const { error } = await supabase.from('bus_locations').upsert(
        {
          route_name: selectedKey,
          latitude,
          longitude,
          session_id: sessionIdRef.current,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'route_name' }
      );
      if (error) {
        setStatus(`Error: ${error.message}`);
      } else {
        setStatus(
          `LIVE #${selectedRoute.no}: ${latitude.toFixed(4)}, ${longitude.toFixed(4)}`
        );
      }
    };

    if (Capacitor.isNativePlatform()) {
      bgWatcherIdRef.current = await BackgroundGeolocation.addWatcher(
        {
          backgroundMessage: `Sharing live location for ${selectedKey}`,
          backgroundTitle: 'SVCE Bus Tracking Live',
          requestPermissions: true,
          stale: false,
          distanceFilter: 5,
        },
        (location, error) => {
          if (error) {
            setStatus(`BG GPS Error: ${error.message || error.code}`);
            return;
          }
          if (location) {
            pushCoords(location.latitude, location.longitude);
          }
        }
      );
    } else {
      if (!navigator.geolocation) {
        setStatus('Geolocation is not supported by your browser.');
        return;
      }
      await requestWakeLock();
      shareWatchIdRef.current = navigator.geolocation.watchPosition(
        (pos) => pushCoords(pos.coords.latitude, pos.coords.longitude),
        (err) => setStatus(`GPS Error: ${err.message}`),
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
      );
    }
  };

  const stopSharing = async () => {
    if (bgWatcherIdRef.current !== null) {
      await BackgroundGeolocation.removeWatcher({ id: bgWatcherIdRef.current });
      bgWatcherIdRef.current = null;
    }
    if (shareWatchIdRef.current !== null) {
      navigator.geolocation.clearWatch(shareWatchIdRef.current);
      shareWatchIdRef.current = null;
    }
    if (sessionIdRef.current) {
      await supabase
        .from('bus_locations')
        .update({ session_id: null })
        .eq('route_name', selectedKey)
        .eq('session_id', sessionIdRef.current);
      sessionIdRef.current = null;
    }
    await releaseWakeLock();
    setIsSharing(false);
    setStatus('Stopped sharing — back to live viewer');
  };

  const currentBus = buses[selectedKey];

  const distanceInfo = useMemo(() => {
    if (!currentBus || !myCoords) return null;
    const km = getDistanceKm(
      myCoords[0],
      myCoords[1],
      currentBus.latitude,
      currentBus.longitude
    );
    const mins = Math.max(1, Math.round((km / AVG_SPEED_KMH) * 60));
    return { km: km.toFixed(2), mins };
  }, [currentBus, myCoords]);

  const collegeDistanceInfo = useMemo(() => {
    if (!currentBus) return null;
    const km = getDistanceKm(
      currentBus.latitude,
      currentBus.longitude,
      SVCE_COORDS[0],
      SVCE_COORDS[1]
    );
    const mins = Math.max(1, Math.round((km / AVG_SPEED_KMH) * 60));
    return { km: km.toFixed(2), mins };
  }, [currentBus]);

  return (
    <div className="app-shell">
      {/* 2.5s Full-Bleed Splash Screen */}
      {showSplash && (
        <div className="splash-overlay">
          <div className="splash-logo-box">
            <div className="splash-ring" />
            <div className="splash-bus-icon">🚌</div>
            <div className="splash-brand-pill">by Jithus</div>
          </div>
          <h1 className="splash-title">SVCE Bus Tracker</h1>
          <p className="splash-subtitle">by Sarvajith Sa • ECE</p>
          <div className="splash-loader">
            <div className="splash-loader-bar" />
          </div>
        </div>
      )}

      {/* Full-Screen Leaflet Map */}
      <div ref={mapContainerRef} className="map-layer" />

      {/* Floating Top Header Pill */}
      <div className="top-header-wrap">
        <div className="header-pill">
          <div className="brand-group">
            <div className="brand-logo-wrap">
              <div className="brand-logo">🚌</div>
              <span className="brand-logo-tag">SVCE</span>
            </div>
            <div className="brand-text">
              <div className="brand-title-row">
                <span className="brand-title">SVCE Bus Tracker</span>
                <span className="jithus-badge">by Sarvajith Sa, ECE</span>
              </div>
              <div className="brand-status">
                <span
                  className={`status-dot ${
                    !isOnline ? 'offline' : isSharing ? 'live' : ''
                  }`}
                />
                <span>
                  {status}
                  {wakeLockActive ? ' • Awake' : ''}
                </span>
              </div>
            </div>
          </div>

          <div className="header-actions">
            <button
              className={`icon-btn ${showAll ? 'active' : ''}`}
              onClick={() => setShowAll((v) => !v)}
              title="Toggle all active buses"
            >
              {showAll ? 'All Live' : 'One Bus'}
            </button>
            <button
              className={`icon-btn ${showingMe ? 'active' : ''}`}
              onClick={toggleMyLocation}
              title="Show my location"
            >
              📍
            </button>
            <button
              className="info-circle-btn"
              onClick={() => setShowAbout(true)}
              title="About & Creator"
              aria-label="About & Creator"
            >
              i
            </button>
          </div>
        </div>
      </div>

      {/* Rounded Bottom Sheet */}
      <div className={`bottom-sheet ${sheetOpen ? '' : 'collapsed'}`}>
        <div
          className="sheet-handle-wrap"
          onClick={() => setSheetOpen((v) => !v)}
        >
          <div className="sheet-handle" />
          <span className="sheet-toggle-label">
            {sheetOpen
              ? 'Hide panel to view full map ▼'
              : 'Show routes & controls ▲'}
          </span>
        </div>

        {/* Mode Switcher */}
        <div className="mode-switch">
          <button
            className={`mode-btn ${mode === 'student' ? 'active' : ''}`}
            onClick={() => setMode('student')}
          >
            Student View
          </button>
          <button
            className={`mode-btn ${mode === 'driver' ? 'active' : ''}`}
            onClick={() => setMode('driver')}
          >
            Driver Share
          </button>
        </div>

        {/* Search Bar */}
        <input
          className="search-input"
          placeholder="Search stop, area, or bus #..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />

        {/* Quick Route Chips */}
        <div className="chips-row">
          {filteredRoutes.slice(0, 8).map((r) => (
            <button
              key={r.no}
              className={`route-chip ${selectedNo === r.no ? 'active' : ''}`}
              disabled={isSharing}
              onClick={() => {
                setSelectedNo(r.no);
                setShowAll(false);
              }}
            >
              #{r.no}
            </button>
          ))}
        </div>

        {/* Full Route Dropdown */}
        <select
          className="route-select"
          value={selectedNo}
          disabled={isSharing}
          onChange={(e) => setSelectedNo(e.target.value)}
        >
          {filteredRoutes.map((r) => (
            <option key={r.no} value={r.no}>
              #{r.no} — {r.name} {r.time ? `(${r.time})` : ''}
            </option>
          ))}
        </select>

        {/* Selected Route Live Info Card */}
        <div className="info-card">
          <div className="info-top">
            <span className="info-route">{selectedKey}</span>
            {distanceInfo && (
              <span className="eta-pill">
                {distanceInfo.km} km • ~{distanceInfo.mins} min
              </span>
            )}
          </div>
          <div className="info-meta">
            <b>Start:</b> {selectedRoute.start}{' '}
            {selectedRoute.time ? `(${selectedRoute.time})` : ''} &nbsp;|&nbsp;{' '}
            <b>Via:</b> {selectedRoute.via}
          </div>
          <div className="info-updated">
            {currentBus
              ? `Last updated: ${new Date(
                  currentBus.updated_at
                ).toLocaleTimeString()} • ${formatAgo(currentBus.updated_at)}`
              : 'No live signal for this route yet'}
          </div>
          {collegeDistanceInfo && (
            <div
              className="info-meta"
              style={{ color: '#0f172a', fontWeight: 700 }}
            >
              🎓 <b>{collegeDistanceInfo.km} km to SVCE</b> (~
              {collegeDistanceInfo.mins} min)
            </div>
          )}
        </div>

        {/* Driver Share Controls */}
        {mode === 'driver' && (
          <>
            {isSharing ? (
              <>
                <div className="live-banner">
                  <span className="status-dot live" />
                  <span>
                    Background tracking active for #{selectedRoute.no} — safe to
                    lock screen
                  </span>
                </div>
                <button className="btn-stop" onClick={stopSharing}>
                  Stop Sharing Live Location
                </button>
              </>
            ) : (
              <div className="driver-row">
                <input
                  className="pin-input"
                  type="password"
                  placeholder="PIN"
                  value={pinInput}
                  onChange={(e) => setPinInput(e.target.value)}
                />
                <button className="btn-start" onClick={startSharing}>
                  Start Sharing
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* About & Creator Modal */}
      {showAbout && (
        <div
          className="modal-backdrop"
          onClick={() => setShowAbout(false)}
        >
          <div
            className="about-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="about-header">
              <div className="about-title-wrap">
                <span className="about-emoji">👨‍💻</span>
                <div>
                  <h2 className="about-title">About & Creator</h2>
                  <p className="about-sub">SVCE Live Bus Tracker</p>
                </div>
              </div>
              <button
                className="modal-close-btn"
                onClick={() => setShowAbout(false)}
              >
                ✕
              </button>
            </div>

            <div className="about-body">
              <div className="about-row">
                <span className="about-label">Creator</span>
                <span className="about-value">Sarvajith Sa (Jithus)</span>
              </div>
              <div className="about-row">
                <span className="about-label">Department</span>
                <span className="about-value">
                  2nd Year, B.E. Electronics &amp; Communication Engineering (ECE),
                  Sri Venkateswara College of Engineering (SVCE), Sriperumbudur
                </span>
              </div>
              <div className="about-row">
                <span className="about-label">Purpose</span>
                <span className="about-value">
                  Student-built utility for real-time college bus tracking for
                  SVCE students &amp; faculty.
                </span>
              </div>

              <div className="about-note">
                Location sharing is strictly voluntary and only active during
                the ride. No personal data is collected. Please do not handle
                your phone while driving.
              </div>

              <button
                className="replay-splash-btn"
                onClick={() => {
                  setShowAbout(false);
                  setShowSplash(true);
                }}
              >
                Replay Loading Logo
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
