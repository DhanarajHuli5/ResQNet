// app/api/emergency/route.ts
import { createClient } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Helper function to calculate distance between two points (Haversine formula)
function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth's radius in kilometers
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Validation helper
function validatePhone(phone: string): boolean {
  const phoneRegex = /^[\d\s\-\+\(\)]+$/;
  return phoneRegex.test(phone) && phone.replace(/\D/g, '').length >= 10;
}

function getDispatchFailureMessage(message: string, error: { code?: string; message: string }) {
  if (process.env.NODE_ENV !== 'development') return message;
  return `${message} (${error.code || 'database error'}: ${error.message})`;
}

function createDashboardNotification(
  recipientType: 'hospital' | 'police_station',
  recipientId: string,
  emergencyId: string,
  distanceKm: number,
  message: string,
  metadata: Record<string, unknown> = {}
) {
  return {
    recipient_type: recipientType,
    recipient_id: recipientId,
    title: 'New SOS emergency',
    message,
    notification_type: 'emergency',
    is_read: false,
    metadata: {
      emergency_id: emergencyId,
      distance_km: distanceKm,
      status: 'pending',
      ...metadata
    }
  };
}

export async function POST(request: NextRequest) {
  try {
    if (!supabaseUrl || !supabaseServiceKey) {
      console.error("Missing environment variables");
      return NextResponse.json(
        { error: "Server configuration error: Missing Supabase credentials" },
        { status: 500 }
      );
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    });

    let body;
    try {
      body = await request.json();
    } catch (_e) {
      return NextResponse.json(
        { error: "Invalid request body" },
        { status: 400 }
      );
    }

    const {
      phone,
      latitude,
      longitude,
      name,
      location_text,
      emergency_type,
      description,
      blood_group,
      allergies,
      medical_conditions,
      user_notes,
      selected_hospital_id, // User can optionally select a specific hospital
      radius_km = 10 // Default 10km radius
    } = body;

    // Validate required fields
    if (!phone || latitude === undefined || longitude === undefined) {
      return NextResponse.json(
        { error: "Missing required fields: phone, latitude, and longitude are required" },
        { status: 400 }
      );
    }

    // Validate phone format
    if (!validatePhone(phone)) {
      return NextResponse.json(
        { error: "Invalid phone number format" },
        { status: 400 }
      );
    }

    // Validate coordinates
    if (
      typeof latitude !== 'number' ||
      typeof longitude !== 'number' ||
      latitude < -90 || latitude > 90 ||
      longitude < -180 || longitude > 180
    ) {
      return NextResponse.json(
        { error: "Invalid coordinates" },
        { status: 400 }
      );
    }

    console.log(`Creating SOS emergency for phone: ${phone}`);

    // Insert emergency data into sos_emergencies table
    const { data: emergencyData, error: dbError } = await supabaseAdmin
      .from("sos_emergencies")
      .insert([
        {
          phone_number: phone.trim(),
          name: name?.trim() || null,
          latitude: latitude,
          longitude: longitude,
          location_text: location_text || null,
          emergency_level: 'critical',
          emergency_type: emergency_type || null,
          description: description?.trim() || null,
          blood_group: blood_group || null,
          allergies: allergies?.trim() || null,
          medical_conditions: medical_conditions?.trim() || null,
          user_notes: user_notes?.trim() || null,
          status: 'pending',
          created_at: new Date().toISOString(),
        },
      ])
      .select()
      .single();

    if (dbError) {
      console.error("Database error:", dbError);
      if (
        dbError.message?.toLowerCase().includes("fetch failed") ||
        dbError.message?.toLowerCase().includes("failed to fetch")
      ) {
        return NextResponse.json(
          {
            error: "Emergency database is temporarily unreachable. Please verify the Supabase project URL and network connection.",
            code: "DATABASE_UNAVAILABLE"
          },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { error: `Failed to save emergency data: ${dbError.message}` },
        { status: 500 }
      );
    }

    console.log(`SOS Emergency created successfully with ID: ${emergencyData.id}`);

    const dispatchRadiusKm =
      typeof radius_km === 'number' && Number.isFinite(radius_km) && radius_km > 0
        ? radius_km
        : 10;
    const emergencyMessage = `${typeof name === 'string' && name.trim() ? name.trim() : 'A user'} needs emergency assistance near ${latitude.toFixed(5)}, ${longitude.toFixed(5)}.`;
    let notifiedHospitals: { id: string; name: string; distance: number }[] = [];
    let notifiedPoliceStations = 0;
    let policeHospitalId: string | null = null;
    const dispatchWarnings: string[] = [];

    if (selected_hospital_id) {
      const { data: selectedHospital, error: hospitalError } = await supabaseAdmin
        .from('hospitals')
        .select('*')
        .eq('id', selected_hospital_id)
        .eq('is_active', true)
        .single();

      if (hospitalError || !selectedHospital) {
        console.error("Failed to find selected hospital for dispatch:", hospitalError);
        dispatchWarnings.push(
          hospitalError
            ? getDispatchFailureMessage("The selected hospital could not be loaded.", hospitalError)
            : "The selected hospital could not be found or is inactive."
        );
      } else {
        const distance = calculateDistance(
          latitude,
          longitude,
          selectedHospital.latitude,
          selectedHospital.longitude
        );
        const { error: notificationError } = await supabaseAdmin
          .from('notifications')
          .insert(createDashboardNotification(
            'hospital',
            selectedHospital.id,
            emergencyData.id,
            distance,
            emergencyMessage
          ));

        if (notificationError) {
          console.error("Failed to create hospital notification:", notificationError);
          dispatchWarnings.push(
            getDispatchFailureMessage("The hospital dashboard notification could not be saved.", notificationError)
          );
        } else {
          notifiedHospitals.push({
            id: selectedHospital.id,
            name: selectedHospital.name,
            distance: distance
          });
          policeHospitalId = selectedHospital.id;
        }
      }
    } else {
      const latDelta = (dispatchRadiusKm + 5) / 111;
      const lonDelta = (dispatchRadiusKm + 5) / (111 * Math.cos(latitude * Math.PI / 180));

      const minLat = latitude - latDelta;
      const maxLat = latitude + latDelta;
      const minLon = longitude - lonDelta;
      const maxLon = longitude + lonDelta;

      const { data: nearbyHospitals, error: hospitalsError } = await supabaseAdmin
        .from('hospitals')
        .select('*')
        .eq('is_active', true)
        .gte('latitude', minLat)
        .lte('latitude', maxLat)
        .gte('longitude', minLon)
        .lte('longitude', maxLon);

      if (hospitalsError) {
        console.error("Failed to find nearby hospitals for dispatch:", hospitalsError);
        dispatchWarnings.push(
          getDispatchFailureMessage("Nearby hospitals could not be loaded.", hospitalsError)
        );
      } else if (nearbyHospitals) {
        const hospitalsWithDistance = nearbyHospitals
          .map(hospital => ({
            ...hospital,
            distance: calculateDistance(
              latitude,
              longitude,
              hospital.latitude,
              hospital.longitude
            )
          }))
          .filter(hospital => hospital.distance <= dispatchRadiusKm)
          .sort((a, b) => a.distance - b.distance);

        if (hospitalsWithDistance.length > 0) {
          policeHospitalId = hospitalsWithDistance[0].id;
        } else {
          dispatchWarnings.push(`No active hospitals were found within ${dispatchRadiusKm} km.`);
        }

        if (hospitalsWithDistance.length > 0) {
          const { error: notificationError } = await supabaseAdmin
            .from('notifications')
            .insert(hospitalsWithDistance.map(hospital =>
              createDashboardNotification(
                'hospital',
                hospital.id,
                emergencyData.id,
                hospital.distance,
                emergencyMessage
              )
            ));

          if (notificationError) {
            console.error("Failed to create hospital notifications:", notificationError);
            dispatchWarnings.push(
              getDispatchFailureMessage("Hospital dashboard notifications could not be saved.", notificationError)
            );
          } else {
            notifiedHospitals = hospitalsWithDistance.map(h => ({
              id: h.id,
              name: h.name,
              distance: h.distance
            }));
          }
        }
      }
    }

    const stationLatDelta = (dispatchRadiusKm + 5) / 111;
    const stationLonDelta = (dispatchRadiusKm + 5) / (111 * Math.cos(latitude * Math.PI / 180));
    const { data: nearbyPoliceStations, error: policeStationsError } = await supabaseAdmin
      .from('police_stations')
      .select('id, name, latitude, longitude')
      .eq('is_active', true)
      .gte('latitude', latitude - stationLatDelta)
      .lte('latitude', latitude + stationLatDelta)
      .gte('longitude', longitude - stationLonDelta)
      .lte('longitude', longitude + stationLonDelta);

    if (policeStationsError) {
      console.error("Failed to find nearby police stations:", policeStationsError);
      dispatchWarnings.push(
        getDispatchFailureMessage("Nearby police stations could not be loaded.", policeStationsError)
      );
    } else {
      const policeStationsWithDistance = (nearbyPoliceStations || [])
        .map(station => ({
          ...station,
          distance: calculateDistance(
            latitude,
            longitude,
            station.latitude,
            station.longitude
          )
        }))
        .filter(station => station.distance <= dispatchRadiusKm);

      if (policeStationsWithDistance.length === 0) {
        dispatchWarnings.push(`No active police stations were found within ${dispatchRadiusKm} km.`);
      } else {
        const { error: policeNotificationError } = await supabaseAdmin
          .from('notifications')
          .insert(policeStationsWithDistance.map(station =>
            createDashboardNotification(
              'police_station',
              station.id,
              emergencyData.id,
              station.distance,
              emergencyMessage,
              { hospital_id: policeHospitalId }
            )
          ));

        if (policeNotificationError) {
          console.error("Failed to create police station notifications:", policeNotificationError);
          dispatchWarnings.push(
            getDispatchFailureMessage("Police dashboard notifications could not be saved.", policeNotificationError)
          );
        } else {
          notifiedPoliceStations = policeStationsWithDistance.length;
        }
      }
    }

    console.log(`Notified ${notifiedHospitals.length} hospitals`);

    return NextResponse.json(
      {
        success: true,
        message: "Emergency created successfully",
        emergency: {
          id: emergencyData.id,
          phone_number: emergencyData.phone_number,
          name: emergencyData.name,
          latitude: emergencyData.latitude,
          longitude: emergencyData.longitude,
          status: emergencyData.status,
          emergency_level: emergencyData.emergency_level,
          created_at: emergencyData.created_at,
        },
        notified_hospitals: notifiedHospitals,
        notified_police_stations: notifiedPoliceStations,
        dispatch_warnings: dispatchWarnings
      },
      { status: 201 }
    );
  } catch (error: unknown) {
    console.error("Unexpected emergency creation error:", error);
    return NextResponse.json(
      {
        error: "An unexpected error occurred. Please try again.",
        details: process.env.NODE_ENV === 'development' ? (error as Error).message : undefined
      },
      { status: 500 }
    );
  }
}

// GET endpoint to retrieve emergencies
export async function GET(request: NextRequest) {
  try {
    if (!supabaseUrl || !supabaseServiceKey) {
      return NextResponse.json(
        {
          status: "error",
          message: "Missing environment variables",
        },
        { status: 500 }
      );
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    });

    const { searchParams } = new URL(request.url);
    const status = searchParams.get('status');
    const phone = searchParams.get('phone');
    const id = searchParams.get('id');
    const hospital_id = searchParams.get('hospital_id');
    const assigned_ambulance_id = searchParams.get('assigned_ambulance_id');
    const assigned_ambulance_number = searchParams.get('assigned_ambulance_number'); // NEW: Filter by vehicle number

    let query = supabaseAdmin
      .from('sos_emergencies')
      .select('*')
      .order('created_at', { ascending: false });

    // Filter by status if provided
    if (status) {
      query = query.eq('status', status);
    }

    // Filter by phone if provided
    if (phone) {
      query = query.eq('phone_number', phone);
    }

    // Filter by ID if provided
    if (id) {
      query = query.eq('id', id);
    }

    // NEW: Filter by assigned_ambulance_id
    if (assigned_ambulance_id) {
      query = query.eq('assigned_ambulance_id', assigned_ambulance_id);
    }

    // NEW: Filter by assigned_ambulance_number
    if (assigned_ambulance_number) {
      query = query.eq('assigned_ambulance_number', assigned_ambulance_number);
    }

    let hospitalEmergencyIds: string[] | null = null;
    if (hospital_id) {
      const { data: notifications, error: notificationsError } = await supabaseAdmin
        .from('notifications')
        .select('metadata')
        .eq('recipient_type', 'hospital')
        .eq('recipient_id', hospital_id)
        .eq('notification_type', 'emergency');

      if (notificationsError) {
        console.error("Failed to fetch hospital notifications:", notificationsError);
        return NextResponse.json({ error: notificationsError.message }, { status: 500 });
      }

      hospitalEmergencyIds = [...new Set(
        (notifications || [])
          .map(notification => notification.metadata?.emergency_id)
          .filter((emergencyId): emergencyId is string => typeof emergencyId === 'string')
      )];

      if (hospitalEmergencyIds.length === 0) {
        return NextResponse.json(
          {
            success: true,
            data: [],
            count: 0
          },
          { status: 200 }
        );
      }

      query = query.in('id', hospitalEmergencyIds);
    }

    let { data, error } = await query;

    if (error && error.message.includes('assigned_ambulance_id')) {
      console.warn("Retrying GET without assigned_ambulance_id filter");
      // Build query again without assigned_ambulance_id
      let fallbackQuery = supabaseAdmin
        .from('sos_emergencies')
        .select('*')
        .order('created_at', { ascending: false });

      if (phone) fallbackQuery = fallbackQuery.eq('phone_number', phone);
      if (id) fallbackQuery = fallbackQuery.eq('id', id);
      if (hospitalEmergencyIds) fallbackQuery = fallbackQuery.in('id', hospitalEmergencyIds);
      if (assigned_ambulance_number) fallbackQuery = fallbackQuery.eq('assigned_ambulance_number', assigned_ambulance_number);

      const retry = await fallbackQuery;
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      console.error("Database error:", error);
      return NextResponse.json(
        { error: error.message },
        { status: 500 }
      );
    }

    return NextResponse.json(
      {
        success: true,
        data: data,
        count: Array.isArray(data) ? data.length : (data ? 1 : 0)
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    console.error("Unexpected error:", error);
    return NextResponse.json(
      {
        error: "An unexpected error occurred",
        details: process.env.NODE_ENV === 'development' ? (error as Error).message : undefined
      },
      { status: 500 }
    );
  }
}

// PATCH endpoint to update emergency status
export async function PATCH(request: NextRequest) {
  try {
    if (!supabaseUrl || !supabaseServiceKey) {
      return NextResponse.json(
        { error: "Server configuration error" },
        { status: 500 }
      );
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
    });

    const body = await request.json();
    const {
      id,
      status,
      hospital_id, // Hospital that is approving
      assigned_ambulance_id, // NEW: For dispatching
      assigned_ambulance_number,
      driver_name,
      driver_phone,
      admin_notes
    } = body;

    if (!id) {
      return NextResponse.json(
        { error: "Emergency ID is required" },
        { status: 400 }
      );
    }

    // If status is being changed to 'acknowledged' and emergency is pending
    if (status === 'acknowledged' && hospital_id) {
      const { data: currentEmergency, error: currentEmergencyError } = await supabaseAdmin
        .from('sos_emergencies')
        .select('status, assigned_hospital_name')
        .eq('id', id)
        .single();

      if (currentEmergencyError) {
        console.error("Failed to check emergency assignment:", currentEmergencyError);
        return NextResponse.json(
          { error: `Failed to check emergency assignment: ${currentEmergencyError.message}` },
          { status: currentEmergencyError.code === 'PGRST116' ? 404 : 500 }
        );
      }

      if (currentEmergency.status !== 'pending') {
        return NextResponse.json(
          {
            error: "Emergency is no longer pending.",
            assigned_to: currentEmergency.assigned_hospital_name || null
          },
          { status: 409 } // Conflict
        );
      }

      // Get hospital details
      const { data: hospital } = await supabaseAdmin
        .from('hospitals')
        .select('*')
        .eq('id', hospital_id)
        .single();

      if (!hospital) {
        return NextResponse.json(
          { error: "Hospital not found" },
          { status: 404 }
        );
      }

      // Update emergency with hospital assignment
      const { data, error } = await supabaseAdmin
        .from('sos_emergencies')
        .update({
          status: 'acknowledged',
          assigned_hospital_name: hospital.name,
          assigned_hospital_lat: hospital.latitude,
          assigned_hospital_lng: hospital.longitude,
          updated_at: new Date().toISOString()
        })
        .eq('id', id)
        .eq('status', 'pending') // Double-check it's still pending
        .select()
        .single();

      if (error) {
        console.error("Update error:", error);
        return NextResponse.json(
          {
            error: error.code === 'PGRST116'
              ? "Emergency is no longer pending."
              : `Failed to assign hospital: ${error.message}`
          },
          { status: error.code === 'PGRST116' ? 409 : 500 }
        );
      }

      const { data: hospitalNotifications, error: notificationsError } = await supabaseAdmin
        .from('notifications')
        .select('id, recipient_id, metadata')
        .eq('recipient_type', 'hospital')
        .eq('notification_type', 'emergency')
        .eq('metadata->>emergency_id', id);

      if (notificationsError) {
        console.error("Failed to load hospital notifications after assignment:", notificationsError);
      } else {
        const respondedAt = new Date().toISOString();
        for (const notification of hospitalNotifications || []) {
          const responseType = notification.recipient_id === hospital_id ? 'approved' : 'timeout';
          const { error: updateNotificationError } = await supabaseAdmin
            .from('notifications')
            .update({
              is_read: true,
              metadata: {
                ...(notification.metadata || {}),
                status: responseType,
                response_type: responseType,
                responded_at: respondedAt
              }
            })
            .eq('id', notification.id);

          if (updateNotificationError) {
            console.error("Failed to update hospital notification:", updateNotificationError);
          }
        }
      }

      return NextResponse.json(
        {
          success: true,
          message: "Emergency assigned successfully",
          data: data
        },
        { status: 200 }
      );
    }

    // Regular update for other status changes
    const updateData: Record<string, any> = {
      updated_at: new Date().toISOString()
    };

    if (status) updateData.status = status;
    // Safely update ambulance ID if column exists (we'll ignore error if it doesn't later)
    if (assigned_ambulance_id) updateData.assigned_ambulance_id = assigned_ambulance_id;
    if (assigned_ambulance_number) updateData.assigned_ambulance_number = assigned_ambulance_number;
    if (driver_name) updateData.driver_name = driver_name;
    if (driver_phone) updateData.driver_phone = driver_phone;
    if (admin_notes) updateData.admin_notes = admin_notes;

    if (status === 'resolved' || status === 'completed') {
      updateData.resolved_at = new Date().toISOString();
      updateData.status = 'resolved'; // Normalize to resolved
    }

    // Perform update, but handle potential missing column 'assigned_ambulance_id'
    let { data, error } = await supabaseAdmin
      .from('sos_emergencies')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();

    if (error && error.message.includes('assigned_ambulance_id')) {
      // Retry without assigned_ambulance_id
      console.warn("Retrying update without assigned_ambulance_id");
      delete updateData.assigned_ambulance_id;
      const retry = await supabaseAdmin
        .from('sos_emergencies')
        .update(updateData)
        .eq('id', id)
        .select()
        .single();
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      console.error("Update error:", error);
      return NextResponse.json(
        { error: error.message },
        { status: 500 }
      );
    }

    return NextResponse.json(
      {
        success: true,
        message: "Emergency updated successfully",
        data: data
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    console.error("Unexpected update error:", error);
    return NextResponse.json(
      { error: "An unexpected error occurred" },
      { status: 500 }
    );
  }
}