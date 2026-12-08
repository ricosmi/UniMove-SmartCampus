
function norm(s) {
  return (s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function createCampusBuildings({ placesData, roomsData, timetableData, engine }) {
  const allPlaces = (placesData && placesData.places) || [];
  const allRooms = (roomsData && roomsData.rooms) || [];
  const sportsPoi = (roomsData && roomsData.sportsPoi) || [];
  const allEvents = (timetableData && timetableData.events) || [];

  const buildingMap = new Map();
  for (const p of allPlaces) {
    if (p.type === "faculty" || p.type === "dorm" || p.type === "hospital") {
      buildingMap.set(p.id, p);
    }
  }

  const enrichedRooms = allRooms
    .map((room) => {
      const building = buildingMap.get(room.buildingId) || null;
      return {
        ...room,
        isInferred: room.identity === "inferred_from_prefix",
        building,
        lat: building ? building.lat : null,
        lon: building ? building.lon : null,
        address: building ? building.addr || building.address || "" : "",
      };
    })
    .filter((r) => r.building !== null);

  function getRoomsByBuilding(buildingId) {
    return enrichedRooms.filter((r) => r.buildingId === buildingId);
  }

  function searchRooms(query, limit = 12) {
    const q = norm(query);
    if (!q) return [];

    const scored = [];
    for (const r of enrichedRooms) {
      const code = norm(r.code);
      const ro = norm(r.name?.ro);
      const hu = norm(r.name?.hu);
      const en = norm(r.name?.en);
      const aliases = (r.aliases || []).map(norm);
      const bName = norm(r.building?.name?.ro);

      // Match subjects taught in this room from timetableData
      const matchingSubjects = allEvents.filter(
        (ev) => ev.room && norm(ev.room) === code && norm(ev.subject).includes(q)
      );

      let score = 0;
      if (code === q || ro === q || aliases.includes(q)) score = 100;
      else if (code.startsWith(q) || ro.startsWith(q) || aliases.some((a) => a.startsWith(q))) score = 85;
      else if (matchingSubjects.length > 0) score = 75;
      else if (
        code.includes(q) ||
        ro.includes(q) ||
        hu.includes(q) ||
        en.includes(q) ||
        aliases.some((a) => a.includes(q))
      ) score = 65;
      else if (`${ro} ${bName}`.includes(q)) score = 50;

      if (score > 0) {
        scored.push({
          room: {
            ...r,
            matchedSubjects: [...new Set(matchingSubjects.map((m) => `${m.subject} (${m.activityType})`))],
          },
          score,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((item) => item.room);
  }

  function resolveRoomDestination(roomRef, lang = "ro") {
    if (!roomRef) return null;

    let room = enrichedRooms.find(
      (r) => r.id === roomRef || norm(r.code) === norm(roomRef)
    );
    if (!room) {
      const matches = searchRooms(roomRef, 1);
      room = matches[0] || null;
    }
    if (!room) return null;

    const buildingPlace =
      engine && typeof engine.resolvePlace === "function"
        ? engine.resolvePlace(room.buildingId)
        : room.building;

    const roomLabel = room.name?.[lang] || room.name?.ro || room.code;
    const buildingLabel =
      room.building?.name?.[lang] || room.building?.name?.ro || "";

    return {
      id: room.id,
      type: "room",
      code: room.code,
      floor: room.floor,
      identity: room.identity || "verified",
      isInferred: room.identity === "inferred_from_prefix",
      buildingId: room.buildingId,
      lat: buildingPlace ? buildingPlace.lat : room.lat,
      lon: buildingPlace ? buildingPlace.lon : room.lon,
      address: room.address,
      label: `${roomLabel} (${buildingLabel}, ${room.floor})`,
      room,
      building: buildingPlace,
    };
  }

  function resolveSubjectActivity(subjectQuery, activityType = null, opts = {}) {
    const sq = norm(subjectQuery);
    const aq = activityType ? norm(activityType) : null;
    const pq = opts.program ? norm(opts.program) : null;

    const matches = allEvents.filter((ev) => {
      if (!norm(ev.subject).includes(sq)) return false;
      if (aq && !norm(ev.activityType).includes(aq)) return false;
      if (pq && !norm(ev.program).includes(pq)) return false;
      if (opts.year && ev.year !== opts.year) return false;
      return true;
    });

    if (!matches.length) return { status: "not_found" };
    const ev = matches[0];

    if (ev.resolution === "not_found" || ev.resolution === "missing_room") {
      return { status: "not_found", event: ev };
    }
    if (ev.resolution?.startsWith("sports_poi")) {
      const poi = sportsPoi.find((p) => p.id === ev.buildingId) || null;
      return { status: "ok", type: "sports_poi", roomCode: ev.room, poi, event: ev };
    }

    const roomObj = enrichedRooms.find((r) => norm(r.code) === norm(ev.room));
    return {
      status: "ok",
      type: "room",
      roomCode: ev.room,
      buildingId: ev.buildingId,
      identity: roomObj?.identity || ev.resolution,
      isInferred: (roomObj?.identity || ev.resolution) === "inferred_from_prefix",
      room: roomObj || null,
      event: ev,
    };
  }

  return {
    allRooms: enrichedRooms,
    sportsPoi,
    allEvents,
    getRoomsByBuilding,
    searchRooms,
    resolveRoomDestination,
    resolveSubjectActivity,
  };
}
