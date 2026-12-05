import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
const supabase = createClient(supabaseUrl, supabaseServiceKey);

const POLICE_NOTIFICATION_TYPE = 'police_station';
const EMERGENCY_NOTIFICATION_TYPE = 'emergency';
const DISPATCH_RADIUS_KM = 50;

function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const toRadians = (degrees: number) => degrees * Math.PI / 180;
    const dLat = toRadians(lat2 - lat1);
    const dLon = toRadians(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRadians(lat1)) *
        Math.cos(toRadians(lat2)) *
        Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getEmergencyId(metadata: unknown): string | null {
    if (typeof metadata !== 'object' || metadata === null || !('emergency_id' in metadata)) {
        return null;
    }

    return typeof metadata.emergency_id === 'string' ? metadata.emergency_id : null;
}

function getMetadataRecord(metadata: unknown): Record<string, unknown> {
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
        return {};
    }

    return metadata as Record<string, unknown>;
}

export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        const { emergency_id, hospital_id, notes } = body;

        if (!emergency_id || !hospital_id) {
            return NextResponse.json(
                { error: 'Missing required fields: emergency_id, hospital_id' },
                { status: 400 }
            );
        }

        const { data: existingNotifications, error: existingError } = await supabase
            .from('notifications')
            .select('id')
            .eq('recipient_type', POLICE_NOTIFICATION_TYPE)
            .eq('notification_type', EMERGENCY_NOTIFICATION_TYPE)
            .eq('metadata->>emergency_id', emergency_id);

        if (existingError) {
            console.error('Database error checking police notifications:', existingError);
            return NextResponse.json({ error: existingError.message }, { status: 500 });
        }

        if (existingNotifications && existingNotifications.length > 0) {
            return NextResponse.json(
                { success: true, alreadyRequested: true, count: existingNotifications.length },
                { status: 200 }
            );
        }

        const { data: emergency, error: emergencyError } = await supabase
            .from('sos_emergencies')
            .select('id, name, latitude, longitude, emergency_type')
            .eq('id', emergency_id)
            .single();

        if (emergencyError || !emergency) {
            console.error('Database error loading emergency for police notification:', emergencyError);
            return NextResponse.json(
                { error: emergencyError?.message || 'Emergency not found' },
                { status: emergencyError ? 500 : 404 }
            );
        }

        const latDelta = (DISPATCH_RADIUS_KM + 5) / 111;
        const lonDelta = (DISPATCH_RADIUS_KM + 5) /
            (111 * Math.cos(emergency.latitude * Math.PI / 180));
        const { data: stations, error: stationsError } = await supabase
            .from('police_stations')
            .select('id, name, latitude, longitude')
            .eq('is_active', true)
            .gte('latitude', emergency.latitude - latDelta)
            .lte('latitude', emergency.latitude + latDelta)
            .gte('longitude', emergency.longitude - lonDelta)
            .lte('longitude', emergency.longitude + lonDelta);

        if (stationsError) {
            console.error('Database error loading police stations:', stationsError);
            return NextResponse.json({ error: stationsError.message }, { status: 500 });
        }

        const nearbyStations = (stations || [])
            .map(station => ({
                ...station,
                distance: calculateDistance(
                    emergency.latitude,
                    emergency.longitude,
                    station.latitude,
                    station.longitude
                )
            }))
            .filter(station => station.distance <= DISPATCH_RADIUS_KM);

        if (nearbyStations.length === 0) {
            return NextResponse.json(
                { error: `No active police stations were found within ${DISPATCH_RADIUS_KM} km` },
                { status: 404 }
            );
        }

        const message = `${emergency.name || 'A user'} needs assistance near ${emergency.latitude.toFixed(5)}, ${emergency.longitude.toFixed(5)}.`;
        const { data, error } = await supabase
            .from('notifications')
            .insert(nearbyStations.map(station => ({
                recipient_type: POLICE_NOTIFICATION_TYPE,
                recipient_id: station.id,
                title: 'New SOS emergency',
                message,
                notification_type: EMERGENCY_NOTIFICATION_TYPE,
                is_read: false,
                metadata: {
                    emergency_id,
                    distance_km: station.distance,
                    hospital_id,
                    status: 'pending',
                    traffic_notes: notes || 'Police assistance requested by hospital.'
                }
            })))
            .select('id');

        if (error) {
            console.error('Database error creating police notifications:', error);
            return NextResponse.json({ error: error.message }, { status: 500 });
        }

        return NextResponse.json(
            { success: true, data, count: data.length },
            { status: 201 }
        );
    } catch (error) {
        console.error('Error in POST /api/police-requests:', error);
        return NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        );
    }
}

export async function GET(req: NextRequest) {
    try {
        const { searchParams } = new URL(req.url);
        const statusFilter = searchParams.get('status');
        const { data: notifications, error: notificationsError } = await supabase
            .from('notifications')
            .select('*')
            .eq('recipient_type', POLICE_NOTIFICATION_TYPE)
            .eq('notification_type', EMERGENCY_NOTIFICATION_TYPE)
            .order('created_at', { ascending: false });

        if (notificationsError) {
            console.error('Database error fetching police notifications:', notificationsError);
            return NextResponse.json({ error: notificationsError.message }, { status: 500 });
        }

        const notificationByEmergency = new Map<string, (typeof notifications)[number]>();
        for (const notification of notifications || []) {
            const emergencyId = getEmergencyId(notification.metadata);
            if (emergencyId && !notificationByEmergency.has(emergencyId)) {
                notificationByEmergency.set(emergencyId, notification);
            }
        }

        const emergencyIds = [...notificationByEmergency.keys()];
        if (emergencyIds.length === 0) {
            return NextResponse.json({ data: [] }, { status: 200 });
        }

        const { data: emergencies, error: emergenciesError } = await supabase
            .from('sos_emergencies')
            .select('*')
            .in('id', emergencyIds);

        if (emergenciesError) {
            console.error('Database error fetching emergencies:', emergenciesError);
            return NextResponse.json({ error: emergenciesError.message }, { status: 500 });
        }

        const hospitalIds = [...new Set(
            [...notificationByEmergency.values()]
                .map(notification => getMetadataRecord(notification.metadata).hospital_id)
                .filter((id): id is string => typeof id === 'string')
        )];
        let hospitals: NonNullable<typeof emergencies> = [];
        if (hospitalIds.length > 0) {
            const { data: hospitalRows, error: hospitalsError } = await supabase
                .from('hospitals')
                .select('id, name, address, latitude, longitude')
                .in('id', hospitalIds);

            if (hospitalsError) {
                console.error('Database error fetching related hospitals:', hospitalsError);
            } else {
                hospitals = hospitalRows || [];
            }
        }

        const requests = [...notificationByEmergency.entries()]
            .map(([emergencyId, notification]) => {
                const emergency = emergencies?.find(row => row.id === emergencyId);
                if (!emergency) return null;

                const metadata = getMetadataRecord(notification.metadata);
                const rawStatus = metadata.status;
                const status = ['pending', 'acknowledged', 'resolved'].includes(String(rawStatus))
                    ? String(rawStatus)
                    : notification.is_read ? 'acknowledged' : 'pending';
                const hospitalId = typeof metadata.hospital_id === 'string' ? metadata.hospital_id : null;

                return {
                    id: notification.id,
                    emergency_id: emergencyId,
                    hospital_id: hospitalId,
                    status,
                    traffic_notes: typeof metadata.traffic_notes === 'string' ? metadata.traffic_notes : null,
                    requested_at: notification.created_at,
                    acknowledged_at: typeof metadata.acknowledged_at === 'string' ? metadata.acknowledged_at : null,
                    updated_at: typeof metadata.updated_at === 'string' ? metadata.updated_at : notification.created_at,
                    emergency,
                    hospital: hospitals.find(hospital => hospital.id === hospitalId) || null
                };
            })
            .filter((request): request is NonNullable<typeof request> => request !== null)
            .filter(request => !statusFilter || request.status === statusFilter);

        return NextResponse.json({ data: requests }, { status: 200 });
    } catch (error) {
        console.error('Error in GET /api/police-requests:', error);
        return NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        );
    }
}

export async function PATCH(req: NextRequest) {
    try {
        const body = await req.json();
        const { id, status, traffic_notes } = body;

        if (!id || !['pending', 'acknowledged', 'resolved'].includes(status)) {
            return NextResponse.json(
                { error: 'A valid id and status are required' },
                { status: 400 }
            );
        }

        const { data: notification, error: notificationError } = await supabase
            .from('notifications')
            .select('id, metadata')
            .eq('id', id)
            .eq('recipient_type', POLICE_NOTIFICATION_TYPE)
            .eq('notification_type', EMERGENCY_NOTIFICATION_TYPE)
            .single();

        if (notificationError || !notification) {
            return NextResponse.json(
                { error: notificationError?.message || 'Police notification not found' },
                { status: notificationError ? 500 : 404 }
            );
        }

        const emergencyId = getEmergencyId(notification.metadata);
        if (!emergencyId) {
            return NextResponse.json({ error: 'Notification has no emergency id' }, { status: 400 });
        }

        const { data: relatedNotifications, error: relatedError } = await supabase
            .from('notifications')
            .select('id, metadata')
            .eq('recipient_type', POLICE_NOTIFICATION_TYPE)
            .eq('notification_type', EMERGENCY_NOTIFICATION_TYPE)
            .eq('metadata->>emergency_id', emergencyId);

        if (relatedError) {
            console.error('Database error finding related police notifications:', relatedError);
            return NextResponse.json({ error: relatedError.message }, { status: 500 });
        }

        const updatedAt = new Date().toISOString();
        for (const relatedNotification of relatedNotifications || []) {
            const metadata = {
                ...getMetadataRecord(relatedNotification.metadata),
                status,
                updated_at: updatedAt,
                ...(status === 'acknowledged' ? { acknowledged_at: updatedAt } : {}),
                ...(traffic_notes !== undefined ? { traffic_notes } : {})
            };
            const { error: updateError } = await supabase
                .from('notifications')
                .update({ is_read: status !== 'pending', metadata })
                .eq('id', relatedNotification.id);

            if (updateError) {
                console.error('Database error updating police notification:', updateError);
                return NextResponse.json({ error: updateError.message }, { status: 500 });
            }
        }

        return NextResponse.json({ success: true, message: 'Police notifications updated' });
    } catch (error) {
        console.error('Error in PATCH /api/police-requests:', error);
        return NextResponse.json(
            { error: 'Internal server error' },
            { status: 500 }
        );
    }
}
