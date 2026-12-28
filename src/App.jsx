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

  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const busMarkersRef = useRef({});
  const myMarkerRef = useRef(null);
  const myWatchIdRef = useRef(null);

  const shareWatchIdRef = useRef(null);
  const wakeLockRef = useRef(null);
  const sessionIdRef = useRef(null);
  const bgWatcherIdRef = useRef(null);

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

  // 1. Initialize Leaflet Map
  useEffect(() => {
    if (mapRef.current) return;

    const map = L.map(mapContainerRef.current).setView(SVCE_COORDS, 12);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);

    mapRef.current = map;

    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // 2. Fetch all buses initially + subscribe to Supabase Realtime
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
      const popupHtml = `<b>${bus.route_name}</b><br/>Updated: ${timeStr}`;

      if (busMarkersRef.current[bus.route_name]) {
        busMarkersRef.current[bus.route_name]
          .setLatLng(latLng)
          .setPopupContent(popupHtml);
      } else {
        const shortNo = bus.route_name.split(' ')[1]?.replace('#', '') || '';
        const busIcon = L.divIcon({
          html: `<div style="display:flex;flex-direction:column;align-items:center;">
            <span style="font-size:24px;line-height:1;">🚌</span>
            <span style="background:#0f172a;color:#38bdf8;font-size:10px;font-weight:700;padding:1px 5px;border-radius:4px;border:1px solid #38bdf8;white-space:nowrap;">${shortNo}</span>
          </div>`,
          className: '',
          iconSize: [40, 42],
          iconAnchor: [20, 21],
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
  }, [buses, selectedKey, showAll, isSharing]);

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
            fillColor: '#3b82f6',
            color: '#ffffff',
            weight: 2,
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
          `LIVE Route #${selectedRoute.no}: ${latitude.toFixed(4)}, ${longitude.toFixed(4)}`
        );
      }
    };

    if (Capacitor.isNativePlatform()) {
      // Android APK: keeps streaming even when screen is locked
      bgWatcherIdRef.current = await BackgroundGeolocation.addWatcher(
        {
          backgroundMessage: `Sharing live location for ${selectedKey}`,
          backgroundTitle: 'SVCE Bus Tracking Live',
          requestPermissions: true,
          stale: false,
          distanceFilter: 10,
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
      // Web / PWA: standard browser GPS + Wake Lock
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

  return (
    <div style={{ fontFamily: 'system-ui, sans-serif', height: '100vh', display: 'flex', flexDirection: 'column', background: '#0f172a', color: '#f8fafc' }}>
      <header style={{ padding: '10px 14px', background: '#1e293b', borderBottom: '1px solid #334155', display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '17px' }}>🚌 SVCE Live Bus Tracker</h2>
            <div style={{ fontSize: '12px', color: isOnline ? '#94a3b8' : '#f87171' }}>
              {status} {wakeLockActive ? '• 🔆 Screen Awake' : ''}
            </div>
          </div>

          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
            <button
              onClick={() => setShowAll((v) => !v)}
              style={{
                padding: '6px 10px',
                borderRadius: '6px',
                border: '1px solid #475569',
                background: showAll ? '#6366f1' : '#0f172a',
                color: '#f8fafc',
                fontSize: '12px',
                cursor: 'pointer',
              }}
            >
              {showAll ? 'Showing All Active' : 'View All Active'}
            </button>

            <button
              onClick={toggleMyLocation}
              style={{
                padding: '6px 10px',
                borderRadius: '6px',
                border: '1px solid #475569',
                background: showingMe ? '#2563eb' : '#0f172a',
                color: '#f8fafc',
                fontSize: '12px',
                cursor: 'pointer',
              }}
            >
              {showingMe ? '📍 My Location ON' : '📍 Show My Location'}
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
          <input
            placeholder="Search stop, area, or bus #..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: '6px', border: '1px solid #475569', background: '#0f172a', color: '#f8fafc', fontSize: '13px', minWidth: '180px', flex: 1 }}
          />

          <select
            value={selectedNo}
            disabled={isSharing}
            onChange={(e) => setSelectedNo(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: '6px', border: '1px solid #475569', background: '#0f172a', color: '#f8fafc', fontSize: '13px', minWidth: '210px', flex: 1 }}
          >
            {filteredRoutes.map((r) => (
              <option key={r.no} value={r.no}>
                #{r.no} — {r.name} {r.time ? `(${r.time})` : ''}
              </option>
            ))}
          </select>

          {!isSharing ? (
            <>
              <input
                type="password"
                placeholder="PIN"
                value={pinInput}
                onChange={(e) => setPinInput(e.target.value)}
                style={{ width: '68px', padding: '6px 8px', borderRadius: '6px', border: '1px solid #475569', background: '#0f172a', color: '#f8fafc', fontSize: '13px' }}
              />
              <button
                onClick={startSharing}
                style={{ padding: '7px 12px', borderRadius: '6px', border: 'none', background: '#22c55e', color: '#052e16', fontWeight: 600, fontSize: '13px', cursor: 'pointer' }}
              >
                Start Sharing
              </button>
            </>
          ) : (
            <button
              onClick={stopSharing}
              style={{ padding: '7px 12px', borderRadius: '6px', border: 'none', background: '#ef4444', color: '#fff', fontWeight: 600, fontSize: '13px', cursor: 'pointer' }}
            >
              Stop Sharing
            </button>
          )}
        </div>

        <div style={{ fontSize: '11px', color: '#cbd5e1', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          <b>Start:</b> {selectedRoute.start} {selectedRoute.time ? `(${selectedRoute.time})` : ''} &nbsp;|&nbsp; <b>Via:</b> {selectedRoute.via}
        </div>
      </header>

      <div ref={mapContainerRef} style={{ flex: 1, width: '100%' }} />

      <footer style={{ padding: '8px 14px', background: '#1e293b', fontSize: '12px', color: '#cbd5e1', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
        <span>
          Route: <b>{selectedKey}</b>
          {distanceInfo && (
            <span style={{ color: '#38bdf8', marginLeft: '10px' }}>
              • <b>{distanceInfo.km} km away</b> (~{distanceInfo.mins} min ETA)
            </span>
          )}
        </span>
        <span>
          {currentBus
            ? `Last updated: ${new Date(currentBus.updated_at).toLocaleTimeString()}`
            : 'No live signal for this route yet'}
        </span>
      </footer>
    </div>
  );
}
