// Where the Learnrithm backend lives. Localhost previews talk to a local backend.
window.LRN_API = location.hostname === 'localhost' ? (new URLSearchParams(location.search).get('api') || 'http://localhost:8080') : 'https://backend.learnrithm.com';
