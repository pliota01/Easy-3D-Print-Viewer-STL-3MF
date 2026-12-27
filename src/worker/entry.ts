import { serve } from './run';
import { parseStl } from './stl';
import { parse3mf } from './threemf';

serve({ stl: parseStl, '3mf': parse3mf });
