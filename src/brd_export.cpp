// SPDX-License-Identifier: GPL-3.0-or-later
//
// Walks KiCad's parsed Allegro database and extracts what a repair
// boardview needs. The data-model notes behind each step (which linked
// lists, which fields) were verified against a Dell LA-H811P (Allegro 17.2).
#include "brd_export.h"

#include <convert/allegro_parser.h>
#include <allegro_db_utils.h>

#include <algorithm>
#include <array>
#include <climits>
#include <cmath>
#include <map>
#include <stdexcept>
#include <unordered_map>

using namespace ALLEGRO;

namespace
{

constexpr double PI = 3.14159265358979323846;

// The viewer works in 0.01 mil units (what Allegro uses for mil boards with
// a units divisor of 100). Boards in other units are rescaled to that.
constexpr double OUT_UNIT_MM = 0.000254;

template <class T>
const T* As( const BRD_DB& db, uint32_t key )
{
    const BLOCK_BASE* b = db.GetObjectByKey( key );
    if( !b || !BlockTypeMatches<T>( b->GetBlockType() ) )
        return nullptr;
    return &BlockDataAs<T>( *b );
}

const std::string& Str( const BRD_DB& db, uint32_t key )
{
    return db.GetString( key ).ToStdString();
}

// ---------------------------------------------------------------- JSON

// Appends s as a JSON string. Valid UTF-8 passes through; stray bytes that
// are not UTF-8 are taken as Latin-1. Control characters become spaces.
void JsonStr( std::string& o, const std::string& s )
{
    o.push_back( '"' );
    const auto*  p = reinterpret_cast<const unsigned char*>( s.data() );
    const size_t n = s.size();

    for( size_t i = 0; i < n; )
    {
        unsigned char c = p[i];

        if( c == '"' || c == '\\' )
        {
            o.push_back( '\\' );
            o.push_back( char( c ) );
            ++i;
        }
        else if( c < 0x20 )
        {
            o.push_back( ' ' );
            ++i;
        }
        else if( c < 0x80 )
        {
            o.push_back( char( c ) );
            ++i;
        }
        else
        {
            size_t len = ( c >= 0xC2 && c <= 0xDF ) ? 2 : ( c >= 0xE0 && c <= 0xEF ) ? 3
                                                    : ( c >= 0xF0 && c <= 0xF4 ) ? 4 : 0;
            bool ok = len && i + len <= n;
            for( size_t k = 1; ok && k < len; ++k )
                ok = ( p[i + k] & 0xC0 ) == 0x80;

            if( ok )
            {
                o.append( s, i, len );
                i += len;
            }
            else
            {
                o.push_back( char( 0xC0 | ( c >> 6 ) ) );
                o.push_back( char( 0x80 | ( c & 0x3F ) ) );
                ++i;
            }
        }
    }
    o.push_back( '"' );
}

void JsonNum( std::string& o, long long v )
{
    char buf[24];
    int  n = std::snprintf( buf, sizeof buf, "%lld", v );
    o.append( buf, n );
}

void JsonNum( std::string& o, double v )
{
    char buf[32];
    int  n = std::snprintf( buf, sizeof buf, "%.10g", v );
    o.append( buf, n );
}

// ------------------------------------------------------------ geometry

struct SEG
{
    int x1, y1, x2, y2, w;
};

// Collects the line segments and arcs of a segment chain. Arcs are split
// into short straight pieces.
void WalkSegs( const BRD_DB& db, uint32_t head, uint32_t parent, std::vector<SEG>& out )
{
    for( const BLOCK_BASE* b : LL_WALKER( head, parent, db ) )
    {
        const uint8_t t = b->GetBlockType();

        if( t == 0x15 || t == 0x16 || t == 0x17 )
        {
            const auto& s = BlockDataAs<BLK_0x15_16_17_SEGMENT>( *b );
            out.push_back( { s.m_StartX, s.m_StartY, s.m_EndX, s.m_EndY, int( s.m_Width ) } );
        }
        else if( t == 0x01 )
        {
            const auto& a = BlockDataAs<BLK_0x01_ARC>( *b );
            const double cx = a.m_CenterX, cy = a.m_CenterY, r = a.m_Radius;
            const bool   cw = a.m_SubType & 0x40;
            const double a0 = std::atan2( a.m_StartY - cy, a.m_StartX - cx );
            const double a1 = std::atan2( a.m_EndY - cy, a.m_EndX - cx );
            double       sweep = a1 - a0;

            if( cw )
            {
                if( sweep >= 0 )
                    sweep -= 2 * PI;
            }
            else if( sweep <= 0 )
            {
                sweep += 2 * PI;
            }

            if( a.m_StartX == a.m_EndX && a.m_StartY == a.m_EndY )
                sweep = cw ? -2 * PI : 2 * PI;

            const int n = std::max( 2, std::min( 48, int( std::fabs( sweep ) * r / 2000 ) + 2 ) );
            int       px = a.m_StartX, py = a.m_StartY;

            for( int i = 1; i <= n; i++ )
            {
                const double an = a0 + sweep * i / n;
                const int    x = i == n ? a.m_EndX : int( std::lround( cx + r * std::cos( an ) ) );
                const int    y = i == n ? a.m_EndY : int( std::lround( cy + r * std::sin( an ) ) );
                out.push_back( { px, py, x, y, int( a.m_Width ) } );
                px = x;
                py = y;
            }
        }
    }
}

bool IsBoardOutline( const LAYER_INFO& l )
{
    return ( l.m_Class == 0x01 || l.m_Class == 0x04 )
           && ( l.m_Subclass == 0xEA || l.m_Subclass == 0xFD );
}

constexpr uint8_t CLASS_ETCH = 0x06;
constexpr uint8_t CLASS_PACKAGE_GEOMETRY = 0x09;

// --------------------------------------------------------------- export

class EXPORTER
{
public:
    EXPORTER( const BRD_DB& aDb, BRD_EXPORT& aOut, const BRD_PROGRESS& aProgress ) :
            db( aDb ), h( *aDb.m_Header ), out( aOut ), progress( aProgress )
    {
    }

    void Run()
    {
        setupUnits();
        collectNets();
        collectDeviceTypes();
        collectLayers();

        tracks.assign( layers.size(), {} );
        fills.assign( layers.size(), {} );

        report( 1, 0, 4 );
        collectParts();
        report( 1, 1, 4 );
        collectNetItems();
        report( 1, 2, 4 );
        collectOutline();
        report( 1, 3, 4 );
        writeJson();
        packBuffers();
    }

private:
    const BRD_DB&       db;
    const FILE_HEADER&  h;
    BRD_EXPORT&         out;
    const BRD_PROGRESS& progress;

    double scale = 1.0;      // input units -> output units (0.01 mil)
    double unitMm = 0.000254;

    std::unordered_map<uint32_t, int>         netIdx;
    std::vector<std::string>                  nets{ "" };
    std::unordered_map<uint32_t, std::string> devOf07;
    std::vector<std::string>                  layers;

    std::string                       partsJson;
    std::vector<int32_t>              vias;
    std::vector<std::vector<int32_t>> tracks;
    std::vector<std::vector<int32_t>> fills;
    std::vector<SEG>                  outline;

    int nParts = 0, nPins = 0, nTrackSegs = 0, nPours = 0, nDropped = 0;

    void report( int phase, int done, int max )
    {
        if( progress.fn )
            progress.fn( phase, done, max, progress.user );
    }

    int32_t S( double v ) const
    {
        return scale == 1.0 ? int32_t( v ) : int32_t( std::llround( v * scale ) );
    }

    void setupUnits()
    {
        double unitLenMm = 0.0254; // mils
        switch( h.m_BoardUnits )
        {
        case BOARD_UNITS::INCHES: unitLenMm = 25.4; break;
        case BOARD_UNITS::MILLIMETERS: unitLenMm = 1.0; break;
        case BOARD_UNITS::CENTIMETERS: unitLenMm = 10.0; break;
        case BOARD_UNITS::MICROMETERS: unitLenMm = 0.001; break;
        default: break;
        }

        const double div = h.m_UnitsDivisor ? double( h.m_UnitsDivisor ) : 1.0;
        unitMm = unitLenMm / div;
        scale = unitMm / OUT_UNIT_MM;

        if( std::fabs( scale - 1.0 ) < 1e-9 )
            scale = 1.0;
    }

    int netOfAssignment( uint32_t key ) const
    {
        const auto* a = As<BLK_0x04_NET_ASSIGNMENT>( db, key );
        if( !a )
            return 0;
        auto it = netIdx.find( a->m_Net );
        return it == netIdx.end() ? 0 : it->second;
    }

    void collectNets()
    {
        for( const auto& n : TYPED_LL_WALKER<BLK_0x1B_NET>( h.m_LL_0x1B_Nets, db ) )
        {
            std::string name = Str( db, n.m_NetName );
            if( name.empty() )
                name = "UNNAMED_" + std::to_string( nets.size() );
            netIdx[n.m_Key] = int( nets.size() );
            nets.push_back( std::move( name ) );
        }
    }

    // Part value (e.g. "49.9_0201_1%"): the 0x03 field with header 0x2 on
    // the 0x06 component, falling back to the device type.
    void collectDeviceTypes()
    {
        for( const auto& c6 : TYPED_LL_WALKER<BLK_0x06_COMPONENT>( h.m_LL_0x06, db ) )
        {
            std::string dev = Str( db, c6.m_CompDeviceType );

            for( const BLOCK_BASE* fb : LL_WALKER( c6.m_Fields, c6.m_Key, db ) )
            {
                if( fb->GetBlockType() != 0x03 )
                    continue;
                const auto& f = BlockDataAs<BLK_0x03_FIELD>( *fb );
                if( f.m_Hdr1 != 0x2 )
                    continue;
                if( const auto* s = std::get_if<std::string>( &f.m_Substruct ) )
                {
                    dev = *s;
                    break;
                }
            }

            for( const BLOCK_BASE* b : LL_WALKER( c6.m_FirstInstPtr, c6.m_Key, db ) )
                if( b->GetBlockType() == 0x07 )
                    devOf07[b->GetKey()] = dev;
        }
    }

    void collectLayers()
    {
        const auto* ll = As<BLK_0x2A_LAYER_LIST>( db, h.m_LayerMap[CLASS_ETCH].m_LayerList0x2A );
        if( ll && ll->m_RefEntries.has_value() )
            for( const auto& e : ll->m_RefEntries.value() )
                layers.push_back( Str( db, e.mLayerNameId ) );
    }

    // Pad shape code for the viewer: r(ect), c(ircle), o(blong), u (rounded
    // rect). Taken from the first non-empty pad component of the padstack.
    void padShape( const BLK_0x1C_PADSTACK& ps, char& shape, bool& throughHole ) const
    {
        throughHole = ps.GetDrillSize() > 0;

        for( size_t i = 0; i < ps.GetLayerCount(); i++ )
        {
            const size_t idx = ps.m_NumFixedCompEntries + i * ps.m_NumCompsPerLayer
                               + BLK_0x1C_PADSTACK::LAYER_COMP_SLOT::PAD;
            if( idx >= ps.m_Components.size() )
                break;

            const auto& pc = ps.m_Components[idx];
            if( pc.m_Type == 0 )
                continue;

            switch( pc.m_Type )
            {
            case 0x02: shape = 'c'; break;
            case 0x0b:
            case 0x0c: shape = 'o'; break;
            case 0x1b: shape = 'u'; break;
            default: shape = 'r';
            }
            break;
        }
    }

    void collectParts()
    {
        std::string pins;
        bool        first = true;

        for( const auto& fpd : TYPED_LL_WALKER<BLK_0x2B_FOOTPRINT_DEF>( h.m_LL_0x2B, db ) )
        {
            const std::string& fpName = Str( db, fpd.m_FpStrRef );

            for( const auto& inst : TYPED_LL_WALKER<BLK_0x2D_FOOTPRINT_INST>( fpd.m_FirstInstPtr, fpd.m_Key, db ) )
            {
                uint32_t refKey = inst.m_InstRef.value_or( 0 );
                if( !refKey )
                    refKey = inst.m_InstRef16x.value_or( 0 );

                const auto* i7 = As<BLK_0x07_COMPONENT_INST>( db, refKey );
                std::string ref = i7 ? Str( db, i7->m_RefDesStrPtr ) : std::string();
                std::string dev;
                if( i7 )
                {
                    auto it = devOf07.find( refKey );
                    if( it != devOf07.end() )
                        dev = it->second;
                }

                // Pins: 0x32 placed pads. m_Coords is a board-absolute
                // bounding box, so no footprint transform is needed.
                pins.clear();
                int np = 0;

                auto nextInFp = []( const BLOCK_BASE& b ) { return BlockDataAs<BLK_0x32_PLACED_PAD>( b ).m_NextInFp; };

                for( const auto& pp : TYPED_LL_WALKER<BLK_0x32_PLACED_PAD>( inst.m_FirstPadPtr, inst.m_Key, db,
                                                                           MISMATCH_POLICY::SKIP, nextInFp ) )
                {
                    const auto* pd = As<BLK_0x0D_PAD>( db, pp.m_PadPtr );
                    std::string pinName = pd ? Str( db, pd->m_NameStrId ) : std::string();

                    const int x0 = std::min( pp.m_Coords[0], pp.m_Coords[2] );
                    const int x1 = std::max( pp.m_Coords[0], pp.m_Coords[2] );
                    const int y0 = std::min( pp.m_Coords[1], pp.m_Coords[3] );
                    const int y1 = std::max( pp.m_Coords[1], pp.m_Coords[3] );

                    char shape = 'r';
                    bool th = false;
                    if( pd )
                        if( const auto* ps = As<BLK_0x1C_PADSTACK>( db, pd->m_PadStack ) )
                            padShape( *ps, shape, th );

                    const int net = netOfAssignment( pp.m_NetPtr );

                    // Mechanical placeholders: no name, no net, no size.
                    if( pinName.empty() && net == 0 && shape == 'r' && x1 - x0 == 0 )
                        continue;

                    pins += np ? ",[" : "[";
                    JsonStr( pins, pinName );
                    pins.push_back( ',' );
                    JsonNum( pins, (long long) net );
                    pins.push_back( ',' );
                    JsonNum( pins, (long long) S( ( double( x0 ) + x1 ) / 2 ) );
                    pins.push_back( ',' );
                    JsonNum( pins, (long long) S( ( double( y0 ) + y1 ) / 2 ) );
                    pins.push_back( ',' );
                    JsonNum( pins, (long long) S( x1 - x0 ) );
                    pins.push_back( ',' );
                    JsonNum( pins, (long long) S( y1 - y0 ) );
                    pins += ",\"";
                    pins.push_back( shape );
                    if( th )
                        pins.push_back( 't' );
                    pins += "\"]";
                    np++;
                }

                // Part outline from package-geometry graphics.
                std::map<int, std::vector<SEG>> bySub;

                for( const auto& g : TYPED_LL_WALKER<BLK_0x14_GRAPHIC>( inst.m_GraphicPtr, inst.m_Key, db ) )
                    if( g.m_Layer.m_Class == CLASS_PACKAGE_GEOMETRY )
                        WalkSegs( db, g.m_SegmentPtr, g.m_Key, bySub[g.m_Layer.m_Subclass] );

                for( const BLOCK_BASE* b : LL_WALKER( inst.m_AssemblyPtr, inst.m_Key, db ) )
                {
                    if( b->GetBlockType() != 0x14 )
                        continue;
                    const auto& g = BlockDataAs<BLK_0x14_GRAPHIC>( *b );
                    if( g.m_Layer.m_Class == CLASS_PACKAGE_GEOMETRY )
                        WalkSegs( db, g.m_SegmentPtr, g.m_Key, bySub[g.m_Layer.m_Subclass] );
                }

                for( const BLOCK_BASE* b : LL_WALKER( inst.m_AreasPtr, inst.m_Key, db ) )
                {
                    if( b->GetBlockType() == 0x28 )
                    {
                        const auto& s = BlockDataAs<BLK_0x28_SHAPE>( *b );
                        if( s.m_Layer.m_Class == CLASS_PACKAGE_GEOMETRY )
                            WalkSegs( db, s.m_FirstSegmentPtr, s.m_Key, bySub[s.m_Layer.m_Subclass] );
                    }
                    else if( b->GetBlockType() == 0x24 )
                    {
                        const auto& r = BlockDataAs<BLK_0x24_RECT>( *b );
                        if( r.m_Layer.m_Class == CLASS_PACKAGE_GEOMETRY )
                        {
                            const int a = r.m_Coords[0], bb = r.m_Coords[1], c = r.m_Coords[2], d = r.m_Coords[3];
                            auto&     o = bySub[r.m_Layer.m_Subclass];
                            o.push_back( { a, bb, c, bb, 0 } );
                            o.push_back( { c, bb, c, d, 0 } );
                            o.push_back( { c, d, a, d, 0 } );
                            o.push_back( { a, d, a, bb, 0 } );
                        }
                    }
                }

                // Prefer assembly, then place bound, then silkscreen.
                const bool              top = inst.m_Layer == 0;
                const std::vector<SEG>* ol = nullptr;
                for( int sc : top ? std::array<int, 3>{ 0xFD, 0xFB, 0xF7 } : std::array<int, 3>{ 0xFC, 0xFA, 0xF6 } )
                {
                    auto it = bySub.find( sc );
                    if( it != bySub.end() && !it->second.empty() )
                    {
                        ol = &it->second;
                        break;
                    }
                }

                if( np == 0 && !ol )
                    continue;

                std::string& P = partsJson;
                P += first ? "\n{\"r\":" : ",\n{\"r\":";
                JsonStr( P, ref );
                P += ",\"d\":";
                JsonStr( P, dev );
                P += ",\"f\":";
                JsonStr( P, fpName );
                P += ",\"s\":";
                JsonNum( P, (long long) inst.m_Layer );
                P += ",\"x\":";
                JsonNum( P, (long long) S( inst.m_CoordX ) );
                P += ",\"y\":";
                JsonNum( P, (long long) S( inst.m_CoordY ) );
                P += ",\"a\":";
                JsonNum( P, inst.m_Rotation / 1000.0 );
                P += ",\"o\":[";
                if( ol )
                {
                    bool f2 = true;
                    for( const SEG& s : *ol )
                    {
                        if( !f2 )
                            P.push_back( ',' );
                        JsonNum( P, (long long) S( s.x1 ) );
                        P.push_back( ',' );
                        JsonNum( P, (long long) S( s.y1 ) );
                        P.push_back( ',' );
                        JsonNum( P, (long long) S( s.x2 ) );
                        P.push_back( ',' );
                        JsonNum( P, (long long) S( s.y2 ) );
                        f2 = false;
                    }
                }
                P += "],\"p\":[";
                P += pins;
                P += "]}";

                first = false;
                nParts++;
                nPins += np;
            }
        }
    }

    void addRing( std::vector<int32_t>& f, const std::vector<SEG>& ring )
    {
        const size_t countAt = f.size();
        f.push_back( 0 );
        int32_t n = 0, lx = INT32_MIN, ly = INT32_MIN;

        for( const SEG& s : ring )
        {
            const int32_t x = S( s.x1 ), y = S( s.y1 );
            if( x == lx && y == ly )
                continue;
            f.push_back( x );
            f.push_back( y );
            lx = x;
            ly = y;
            n++;
        }

        f[countAt] = n;
    }

    // Traces, pours and vias hang off each net's 0x04 assignments.
    void collectNetItems()
    {
        std::vector<SEG> segs, holes;

        for( const auto& n : TYPED_LL_WALKER<BLK_0x1B_NET>( h.m_LL_0x1B_Nets, db ) )
        {
            const int ni = netIdx[n.m_Key];

            for( const auto& as : TYPED_LL_WALKER<BLK_0x04_NET_ASSIGNMENT>( n.m_Assignment, n.m_Key, db ) )
            {
                for( const BLOCK_BASE* b : LL_WALKER( as.m_ConnItem, as.m_Key, db ) )
                {
                    const uint8_t t = b->GetBlockType();

                    if( t == 0x05 )
                    {
                        const auto& tr = BlockDataAs<BLK_0x05_TRACK>( *b );
                        if( tr.m_Layer.m_Class != CLASS_ETCH )
                            continue;
                        if( tr.m_Layer.m_Subclass >= tracks.size() )
                        {
                            nDropped++;
                            continue;
                        }

                        segs.clear();
                        WalkSegs( db, tr.m_FirstSegPtr, tr.m_Key, segs );
                        auto& T = tracks[tr.m_Layer.m_Subclass];
                        for( const SEG& s : segs )
                        {
                            T.insert( T.end(), { S( s.x1 ), S( s.y1 ), S( s.x2 ), S( s.y2 ), S( s.w ), ni } );
                            nTrackSegs++;
                        }
                    }
                    else if( t == 0x28 )
                    {
                        const auto& sh = BlockDataAs<BLK_0x28_SHAPE>( *b );
                        if( sh.m_Layer.m_Class != CLASS_ETCH )
                            continue;
                        if( sh.m_Layer.m_Subclass >= fills.size() )
                        {
                            nDropped++;
                            continue;
                        }

                        segs.clear();
                        WalkSegs( db, sh.m_FirstSegmentPtr, sh.m_Key, segs );
                        if( segs.size() < 3 )
                            continue;

                        auto&        F = fills[sh.m_Layer.m_Subclass];
                        const size_t head = F.size();
                        F.push_back( ni );
                        F.push_back( 0 ); // ring count
                        int rings = 0;
                        addRing( F, segs );
                        rings++;

                        // Holes: the 0x34 keepout chain.
                        int guard = 0;
                        for( uint32_t hk = sh.m_FirstKeepoutPtr; hk && guard < 1000000; ++guard )
                        {
                            const BLOCK_BASE* hb = db.GetObjectByKey( hk );
                            if( !hb || hb->GetBlockType() != 0x34 )
                                break;
                            const auto& ko = BlockDataAs<BLK_0x34_KEEPOUT>( *hb );
                            holes.clear();
                            WalkSegs( db, ko.m_FirstSegmentPtr, ko.m_Key, holes );
                            if( holes.size() >= 3 )
                            {
                                addRing( F, holes );
                                rings++;
                            }
                            hk = ko.m_Next;
                        }

                        F[head + 1] = rings;
                        nPours++;
                    }
                    else if( t == 0x33 )
                    {
                        const auto& vi = BlockDataAs<BLK_0x33_VIA>( *b );
                        int         dia = 0, drill = 0;
                        if( const auto* ps = As<BLK_0x1C_PADSTACK>( db, vi.m_Padstack ) )
                        {
                            drill = int( ps->GetDrillSize() );
                            const size_t idx = ps->m_NumFixedCompEntries + BLK_0x1C_PADSTACK::LAYER_COMP_SLOT::PAD;
                            if( ps->GetLayerCount() > 0 && idx < ps->m_Components.size() )
                                dia = ps->m_Components[idx].m_W;
                        }
                        vias.insert( vias.end(), { S( vi.m_CoordsX ), S( vi.m_CoordsY ), S( dia ), S( drill ), ni } );
                    }
                }
            }
        }
    }

    // Board outline: graphics and shapes on the outline classes/subclasses.
    void collectOutline()
    {
        for( const auto& bp : db.m_Blocks )
        {
            const uint8_t t = bp->GetBlockType();

            if( t == 0x14 )
            {
                const auto& g = BlockDataAs<BLK_0x14_GRAPHIC>( *bp );
                if( IsBoardOutline( g.m_Layer ) )
                    WalkSegs( db, g.m_SegmentPtr, g.m_Key, outline );
            }
            else if( t == 0x28 )
            {
                const auto& s = BlockDataAs<BLK_0x28_SHAPE>( *bp );
                if( IsBoardOutline( s.m_Layer ) )
                    WalkSegs( db, s.m_FirstSegmentPtr, s.m_Key, outline );
            }
        }
    }

    std::string formatVersion() const
    {
        switch( db.m_FmtVer )
        {
        case FMT_VER::V_160: return "16.0";
        case FMT_VER::V_161: return "16.1";
        case FMT_VER::V_162: return "16.2";
        case FMT_VER::V_164: return "16.4";
        case FMT_VER::V_165: return "16.5";
        case FMT_VER::V_166: return "16.6";
        case FMT_VER::V_172: return "17.2";
        case FMT_VER::V_174: return "17.4";
        case FMT_VER::V_175: return "17.5";
        case FMT_VER::V_180: return "18.0";
        case FMT_VER::V_181: return "18.1";
        case FMT_VER::V_190: return "19.0";
        default: return "";
        }
    }

    std::string allegroVersion() const
    {
        std::string v( h.m_AllegroVersion.data(), h.m_AllegroVersion.size() );
        v.resize( std::strlen( v.c_str() ) );
        while( !v.empty() && ( v.back() == ' ' || v.back() == '\0' ) )
            v.pop_back();
        return v;
    }

    // {
    //   "format": 1,
    //   "unit": 0.01,              mils per coordinate unit
    //   "allegro": "17.2",         binary format version
    //   "allegroBuild": "...",     raw version string from the file header
    //   "layers": ["TOP", ...],    copper layers, top to bottom
    //   "nets": ["", "GND", ...],  index 0 = no net
    //   "outline": [x1,y1,x2,y2, ...],
    //   "parts": [{ "r": refdes, "d": value, "f": footprint, "s": 0 top / 1 bottom,
    //               "x", "y", "a": rotation in degrees,
    //               "o": [x1,y1,x2,y2, ...] outline segments,
    //               "p": [[name, net, cx, cy, w, h, shape], ...] }],
    //   "bufs": { "vias": 0, "tracks": [..], "fills": [..] },  indices into BRD_EXPORT::bufs
    //   "stats": { ... }
    // }
    void writeJson()
    {
        std::string& o = out.json;
        o.clear();
        o.reserve( partsJson.size() + nets.size() * 24 + outline.size() * 32 + 1024 );

        o += "{\"format\":1,\"unit\":0.01,\"allegro\":";
        JsonStr( o, formatVersion() );
        o += ",\"allegroBuild\":";
        JsonStr( o, allegroVersion() );
        o += ",\"sourceUnitMm\":";
        JsonNum( o, unitMm );

        o += ",\n\"layers\":[";
        for( size_t i = 0; i < layers.size(); i++ )
        {
            if( i )
                o.push_back( ',' );
            JsonStr( o, layers[i] );
        }

        o += "],\n\"nets\":[";
        for( size_t i = 0; i < nets.size(); i++ )
        {
            if( i )
                o.push_back( ',' );
            JsonStr( o, nets[i] );
        }

        o += "],\n\"outline\":[";
        for( size_t i = 0; i < outline.size(); i++ )
        {
            const SEG& s = outline[i];
            if( i )
                o.push_back( ',' );
            JsonNum( o, (long long) S( s.x1 ) );
            o.push_back( ',' );
            JsonNum( o, (long long) S( s.y1 ) );
            o.push_back( ',' );
            JsonNum( o, (long long) S( s.x2 ) );
            o.push_back( ',' );
            JsonNum( o, (long long) S( s.y2 ) );
        }

        o += "],\n\"parts\":[";
        o += partsJson;
        o += "],\n";

        // Buffer 0 = vias, then one per layer for tracks, then for fills.
        const size_t L = layers.size();
        o += "\"bufs\":{\"vias\":0,\"tracks\":[";
        for( size_t i = 0; i < L; i++ )
        {
            if( i )
                o.push_back( ',' );
            JsonNum( o, (long long) ( 1 + i ) );
        }
        o += "],\"fills\":[";
        for( size_t i = 0; i < L; i++ )
        {
            if( i )
                o.push_back( ',' );
            JsonNum( o, (long long) ( 1 + L + i ) );
        }
        o += "]},\n\"stats\":{\"objects\":";
        JsonNum( o, (long long) db.m_Blocks.size() );
        o += ",\"parts\":";
        JsonNum( o, (long long) nParts );
        o += ",\"pins\":";
        JsonNum( o, (long long) nPins );
        o += ",\"nets\":";
        JsonNum( o, (long long) nets.size() );
        o += ",\"vias\":";
        JsonNum( o, (long long) ( vias.size() / 5 ) );
        o += ",\"trackSegments\":";
        JsonNum( o, (long long) nTrackSegs );
        o += ",\"pours\":";
        JsonNum( o, (long long) nPours );
        o += ",\"droppedItems\":";
        JsonNum( o, (long long) nDropped );
        o += "}}";
    }

    void packBuffers()
    {
        out.bufs.clear();
        out.bufs.reserve( 1 + 2 * layers.size() );
        out.bufs.push_back( std::move( vias ) );
        for( auto& t : tracks )
            out.bufs.push_back( std::move( t ) );
        for( auto& f : fills )
            out.bufs.push_back( std::move( f ) );
    }
};

struct PROGRESS_BRIDGE
{
    const BRD_PROGRESS* p;
    static void cb( int done, int max, void* user )
    {
        auto* self = static_cast<PROGRESS_BRIDGE*>( user );
        if( self->p->fn )
            self->p->fn( 0, done, max, self->p->user );
    }
};

} // namespace


void BrdParseAndExport( const uint8_t* aData, size_t aSize, BRD_EXPORT& aOut, const BRD_PROGRESS& aProgress )
{
    std::unique_ptr<BRD_DB> db;

    try
    {
        PROGRESS_BRIDGE   bridge{ &aProgress };
        PROGRESS_REPORTER reporter;
        reporter.m_cb = &PROGRESS_BRIDGE::cb;
        reporter.m_user = &bridge;

        FILE_STREAM stream( aData, aSize );
        PARSER      parser( stream, &reporter );
        db = parser.Parse();
    }
    catch( const IO_ERROR& e )
    {
        throw std::runtime_error( e.What().ToStdString() );
    }

    if( !db || !db->m_Header )
        throw std::runtime_error( "The file could not be parsed as an Allegro board." );

    try
    {
        EXPORTER( *db, aOut, aProgress ).Run();
    }
    catch( const IO_ERROR& e )
    {
        throw std::runtime_error( "Error while reading board data: " + e.What().ToStdString() );
    }
}
